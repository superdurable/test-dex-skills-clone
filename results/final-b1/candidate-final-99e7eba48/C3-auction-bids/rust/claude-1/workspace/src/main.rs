mod auction;
mod registry;

use std::path::PathBuf;
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use auction::controller::{AuctionController, BidError};
use dex_sdk::*;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt().init();
    let server = std::env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".into());
    let cache_dir = tempfile::tempdir()?;
    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(
        PathBuf::from(cache_dir.path()),
        64 * 1024 * 1024,
        10_000,
    )?)?);
    let registry = registry::create_registry()?;
    let worker = Arc::new(Worker::try_new(
        registry.clone(),
        Arc::clone(&cache),
        WorkerOptions::new()
            .server_address(&server)
            .pull(PullWorkerOptions::new().max_concurrent_tasks(16)),
    )?);
    let running = Arc::clone(&worker);
    let worker_thread = thread::spawn(move || running.start());
    tokio::runtime::Builder::new_current_thread().enable_all().build()?.block_on(async {
        tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await
    })??;
    let client = Arc::new(Client::try_new(
        registry,
        Arc::clone(&cache),
        ClientOptions::new().server_address(&server),
    )?);
    let controller = Arc::new(AuctionController::new(Arc::clone(&client)));

    // Demo: 8 bidders x 40 concurrent bids, one invalid bid, paging, seller ends.
    let lot = format!("lot-demo-{}", std::process::id());
    controller.open_lot(&lot, "Antique clock")?;
    println!("invalid bid: {:?}", controller.place_bid(&lot, "", 5).err());
    println!("invalid bid: {:?}", controller.place_bid(&lot, "zoe", 0).err());
    let handles: Vec<_> = (0..8)
        .map(|b| {
            let (controller, lot) = (Arc::clone(&controller), lot.clone());
            thread::spawn(move || {
                for i in 0..40 {
                    controller.place_bid(&lot, &format!("bidder-{b}"), 100 + i).expect("bid accepted");
                }
            })
        })
        .collect();
    for h in handles {
        h.join().unwrap();
    }
    controller.end_auction(&lot, "Sold to the room")?;
    let result = client.wait_for_flow_with_timeout(&lot, Duration::from_secs(60))?;
    println!("flow status: {:?}", result.status());
    println!("lot: {:?}", controller.get_lot(&lot)?);
    let mut cursor = None;
    loop {
        let page = controller.get_bids_page(&lot, cursor)?;
        println!("page of {} bids, newest seq {:?}", page.bids.len(), page.bids.first().map(|b| b.sequence));
        match page.older_cursor {
            Some(c) => cursor = Some(c),
            None => break,
        }
    }
    match controller.place_bid(&lot, "late", 1) {
        Err(BidError::AuctionNotOpen) => println!("late bid refused: auction not open"),
        other => println!("late bid: {other:?}"),
    }

    // Unsold path (skips the first 30-day wait of a lot with no bids).
    let quiet = format!("lot-quiet-{}", std::process::id());
    controller.open_lot(&quiet, "Unwanted vase")?;
    thread::sleep(Duration::from_secs(2));
    controller.skip_first_inactivity_wait(&quiet)?;
    client.wait_for_flow_with_timeout(&quiet, Duration::from_secs(60))?;
    println!("quiet lot: {:?}", controller.get_lot(&quiet)?);

    worker.stop();
    worker_thread.join().expect("worker thread")?;
    cache.close()?;
    Ok(())
}
