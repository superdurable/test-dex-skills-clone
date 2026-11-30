mod controller;
mod print_order;
mod render_service;

use std::sync::Arc;
use std::thread;
use std::time::Duration;

use dex_sdk::{
    BlobCache, BlobCacheConfig, Client, ClientOptions, PullWorkerOptions, Registry, SdkResult,
    Worker, WorkerOptions,
};

use controller::OrderController;
use print_order::{PhotoSpec, PrintOrderFlow, PrintOrderRequest};

fn create_registry() -> SdkResult<Registry> {
    Registry::new().register(PrintOrderFlow::default())
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt().init();
    let server = std::env::var("DEX_SERVER").unwrap_or_else(|_| "127.0.0.1:8801".to_string());
    let cache_dir = std::env::temp_dir().join("photo-print-orders-cache");
    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(cache_dir, 64 * 1024 * 1024, 10_000)?)?);
    let registry = create_registry()?;
    let worker = Arc::new(Worker::try_new(
        registry.clone(),
        Arc::clone(&cache),
        WorkerOptions::new()
            .server_address(&server)
            .pull(PullWorkerOptions::new().max_concurrent_tasks(32)),
    )?);
    let client = Arc::new(Client::try_new(
        registry,
        Arc::clone(&cache),
        ClientOptions::new().server_address(&server),
    )?);
    let running = Arc::clone(&worker);
    let worker_thread = thread::spawn(move || running.start());
    tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()?
        .block_on(async {
            tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await
        })??;

    // Demo: submit one order, then poll its state like shop staff would.
    let controller = OrderController::new(Arc::clone(&client));
    let order_id = std::env::args().nth(1).unwrap_or_else(|| "demo-1".to_string());
    let photos = (1..=3)
        .map(|i| PhotoSpec {
            photo_id: format!("photo-{i}"),
            print_size: "10x15".to_string(),
            paper_type: "glossy".to_string(),
        })
        .collect();
    controller.submit_order(PrintOrderRequest { order_id: order_id.clone(), photos })?;

    for _ in 0..60 {
        let view = controller.get_order(&order_id)?;
        println!("{view:#?}");
        if view.packing_summary.is_some() {
            break;
        }
        thread::sleep(Duration::from_secs(1));
    }

    worker.stop();
    worker_thread.join().expect("worker thread panicked")?;
    cache.close()?;
    Ok(())
}
