mod flow;
use dex_sdk::{
    BlobCache, BlobCacheConfig, Client, ClientOptions, IdReusePolicy, PullWorkerOptions, Registry,
    StartFlowOptions, Worker, WorkerOptions,
};
use flow::{Order, PrintOrder, STATE};
use std::{error::Error, path::PathBuf, sync::Arc, thread, time::Duration};

fn main() -> Result<(), Box<dyn Error>> {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .init();
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 2 {
        return Err(
            "usage: photo-orders worker | start ORDER_ID REQUEST_ID ORDER.json | read ORDER_ID"
                .into(),
        );
    }
    let address = std::env::var("DEX_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".into());
    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(
        PathBuf::from(format!("/tmp/photo-orders-cache-{}", std::process::id())),
        64 * 1024 * 1024,
        10000,
    )?)?);
    let registry = Registry::new().register(PrintOrder::default())?;
    if args[1] == "worker" && args.len() == 2 {
        let worker = Arc::new(Worker::try_new(
            registry,
            Arc::clone(&cache),
            WorkerOptions::new()
                .server_address(&address)
                .pull(PullWorkerOptions::new().max_concurrent_tasks(256)),
        )?);
        let w = Arc::clone(&worker);
        let handle = thread::spawn(move || w.start());
        let rt = tokio::runtime::Runtime::new()?;
        rt.block_on(async {
            tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await
        })??;
        eprintln!("Worker registered at {address}; press Enter to stop");
        let mut line = String::new();
        std::io::stdin().read_line(&mut line)?;
        worker.stop();
        handle.join().map_err(|_| "worker panicked")??;
    } else {
        let client = Client::try_new(
            registry,
            Arc::clone(&cache),
            ClientOptions::new().server_address(&address),
        )?;
        match args[1].as_str() {
            "start" if args.len() == 5 => {
                let order: Order = serde_json::from_str(&std::fs::read_to_string(&args[4])?)?;
                if order.photos.is_empty()
                    || order.photos.len() > 200
                    || order.photos.iter().any(|p| {
                        p.photo_id.trim().is_empty()
                            || p.print_size.trim().is_empty()
                            || p.paper_type.trim().is_empty()
                    })
                {
                    return Err("invalid order: require 1-200 photos with nonempty fields".into());
                }
                let run = client.start_flow_with_options(
                    &PrintOrder::default(),
                    &args[2],
                    order,
                    StartFlowOptions::new()
                        .request_id(&args[3])
                        .id_reuse_policy(IdReusePolicy::Disallow),
                )?;
                println!("{}", serde_json::json!({"order_id":args[2],"run_id":run}));
            }
            "read" if args.len() == 3 => {
                let (state,) = client.get_attributes(&args[2], (&*STATE,))?;
                println!(
                    "{}",
                    serde_json::to_string(&state.unwrap_or(flow::OrderState::Rendering))?
                );
            }
            _ => return Err("invalid command or arguments".into()),
        }
    }
    cache.close()?;
    Ok(())
}
