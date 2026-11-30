use auction::{AuctionFlow, Bid, controller::AuctionController};
use dex_sdk::{
    BlobCache, BlobCacheConfig, Client, ClientOptions, PullWorkerOptions, Registry, Worker,
    WorkerOptions,
};
use std::{env, error::Error, path::PathBuf, sync::Arc, thread, time::Duration};

#[tokio::main]
async fn main() -> Result<(), Box<dyn Error>> {
    tracing_subscriber::fmt().init();
    let args: Vec<String> = env::args().collect();
    if args.len() < 2 || (args[1] != "worker" && args.len() < 3) {
        return Err("usage: auction <start|bid|close|status|bids> <flow-id> [arguments]".into());
    }
    let address = env::var("DEX_SERVER").unwrap_or_else(|_| "http://127.0.0.1:8080".into());
    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(
        PathBuf::from(format!(".dex-cache/{}", std::process::id())),
        64 * 1024 * 1024,
        10_000,
    )?)?);
    let registry = Registry::new().register(AuctionFlow::default())?;
    let worker = Arc::new(Worker::try_new(
        registry.clone(),
        cache.clone(),
        WorkerOptions::new()
            .server_address(&address)
            .pull(PullWorkerOptions::new().max_concurrent_tasks(16)),
    )?);
    let client = Client::try_new(
        registry,
        cache.clone(),
        ClientOptions::new().server_address(&address),
    )?;
    let w = worker.clone();
    let handle = thread::spawn(move || w.start());
    tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await??;
    if args[1] == "worker" {
        tokio::signal::ctrl_c().await?;
        worker.stop();
        handle.join().map_err(|_| "worker panicked")??;
        cache.close()?;
        return Ok(());
    }
    let ctl = AuctionController { client: &client };
    let result: Result<(), Box<dyn Error>> = (|| {
        match args[1].as_str() {
            "start" => println!(
                "run: {}",
                ctl.start(&args[2], args.get(3).ok_or("start requires request ID")?)?
            ),
            "bid" => println!(
                "{:?}",
                ctl.bid(
                    &args[2],
                    Bid {
                        bidder: args.get(3).ok_or("bid requires bidder")?.clone(),
                        amount_cents: args.get(4).ok_or("bid requires amount in cents")?.parse()?
                    }
                )?
            ),
            "close" => {
                ctl.close(&args[2], args.get(3).ok_or("close requires note")?.clone())?;
                println!("close requested");
            }
            "status" => println!(
                "{:?}; {:?}",
                client.describe_flow(&args[2])?.status,
                ctl.outcome(&args[2])?
            ),
            "bids" => println!(
                "{:?}",
                ctl.bids(&args[2], args.get(3).map(|x| x.parse()).transpose()?)?
            ),
            _ => return Err("unknown command".into()),
        }
        Ok(())
    })();
    worker.stop();
    handle.join().map_err(|_| "worker panicked")??;
    cache.close()?;
    result
}
