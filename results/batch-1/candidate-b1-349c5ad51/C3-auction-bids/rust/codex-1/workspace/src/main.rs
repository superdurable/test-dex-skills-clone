mod auction;
mod controller;
use auction::*;
use controller::Controller;
use dex_sdk::*;
use std::{path::PathBuf, sync::Arc, thread, time::Duration};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt().init();
    let registry = Registry::new().register(Auction::default())?;
    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(
        PathBuf::from(".dex-cache"),
        64 * 1024 * 1024,
        10_000,
    )?)?);
    let address = std::env::var("DEX_ADDRESS").unwrap_or_else(|_| "http://127.0.0.1:8801".into());
    let client = Client::try_new(
        registry.clone(),
        Arc::clone(&cache),
        ClientOptions::new().server_address(&address),
    )?;
    let worker = Arc::new(Worker::try_new(
        registry,
        Arc::clone(&cache),
        WorkerOptions::new()
            .server_address(&address)
            .pull(PullWorkerOptions::new().max_concurrent_tasks(16)),
    )?);
    let running = Arc::clone(&worker);
    let handle = thread::spawn(move || running.start());
    tokio::runtime::Runtime::new()?.block_on(async {
        tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await
    })??;
    let args: Vec<String> = std::env::args().collect();
    let controller = Controller { client: &client };
    let outcome: Result<(), Box<dyn std::error::Error>> = (|| {
        match args.get(1).map(String::as_str) {
            Some("worker") => {
                eprintln!("worker ready; press Enter to stop");
                let mut line = String::new();
                std::io::stdin().read_line(&mut line)?;
            }
            Some("start") if args.len() == 4 => {
                println!("{}", controller.start(&args[2], &args[3])?)
            }
            Some("bid") if args.len() == 5 => println!(
                "{:?}",
                controller.bid(
                    &args[2],
                    Bid {
                        bidder: args[3].clone(),
                        amount_cents: args[4].parse()?
                    }
                )?
            ),
            Some("close") if args.len() == 4 => {
                println!("{:?}", controller.close(&args[2], args[3].clone())?)
            }
            Some("state") if args.len() == 3 => println!("{:?}", controller.state(&args[2])?),
            Some("bids") if args.len() == 3 || args.len() == 4 => println!(
                "{:?}",
                controller.bids(&args[2], args.get(3).map(|s| s.parse()).transpose()?)?
            ),
            _ => eprintln!(
                "usage: auction start ID REQUEST_ID | bid ID BIDDER CENTS | close ID NOTE | state ID | bids ID [BEFORE]"
            ),
        }
        Ok(())
    })();
    worker.stop();
    handle.join().map_err(|_| "worker panicked")??;
    cache.close()?;
    outcome
}
