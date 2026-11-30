use dex_auction::{auction::AuctionFlow, controller::AuctionController};
use dex_sdk::{
    BlobCache, BlobCacheConfig, Client, ClientOptions, PullWorkerOptions, Registry, Worker,
    WorkerOptions,
};
use std::{env, path::PathBuf, sync::Arc, thread, time::Duration};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .init();
    let args: Vec<String> = env::args().collect();
    if args.len() < 2 || (args[1] != "worker" && args.len() < 3) {
        return Err(
            "usage: dex-auction worker | <start|bid|close|state|page> LOT [arguments]".into(),
        );
    }
    let address = env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".into());
    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(
        PathBuf::from(format!("/tmp/dex-auction-cache-{}", std::process::id())),
        64 * 1024 * 1024,
        10_000,
    )?)?);
    let registry = Registry::new().register(AuctionFlow::default())?;
    let worker = Arc::new(Worker::try_new(
        registry.clone(),
        Arc::clone(&cache),
        WorkerOptions::new()
            .server_address(&address)
            .pull(PullWorkerOptions::new().max_concurrent_tasks(16)),
    )?);
    let w = Arc::clone(&worker);
    let thread = thread::spawn(move || w.start());
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    rt.block_on(async {
        tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await
    })??;
    let client = Client::try_new(
        registry,
        Arc::clone(&cache),
        ClientOptions::new().server_address(&address),
    )?;
    if args[1] == "worker" {
        eprintln!("Worker ready; press Enter to stop");
        let mut line = String::new();
        std::io::stdin().read_line(&mut line)?;
        worker.stop();
        thread.join().map_err(|_| "worker panicked")??;
        cache.close()?;
        return Ok(());
    }
    let ctl = AuctionController { client: &client };
    let result: Result<String, Box<dyn std::error::Error>> = (|| {
        Ok(match args[1].as_str() {
            "start" => serde_json::to_string(&ctl.start(
                &args[2],
                args.get(3).ok_or("start needs a stable request ID")?,
            )?)?,
            "bid" => serde_json::to_string(&ctl.bid(
                &args[2],
                args.get(3).ok_or("bid needs a bidder")?.clone(),
                args.get(4).ok_or("bid needs amount in cents")?.parse()?,
            )?)?,
            "close" => {
                ctl.close(&args[2], args.get(3).ok_or("close needs a note")?.clone())?;
                "\"close requested\"".into()
            }
            "state" => serde_json::to_string(&ctl.state(&args[2])?)?,
            "page" => serde_json::to_string(
                &ctl.page(&args[2], args.get(3).map(|s| s.parse()).transpose()?)?,
            )?,
            _ => return Err("unknown command".into()),
        })
    })();
    worker.stop();
    thread.join().map_err(|_| "worker panicked")??;
    cache.close()?;
    println!("{}", result?);
    Ok(())
}
