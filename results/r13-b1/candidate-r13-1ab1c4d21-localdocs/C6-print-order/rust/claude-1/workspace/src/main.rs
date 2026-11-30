//! Controller. Usage:
//!   print-orders worker                 run the Dex Worker (blocks)
//!   print-orders start <order.json>     place an order (idempotent per order number)
//!   print-orders status <order_number>  read "rendering"/"ready"/"failed" and the packing summary
//!   print-orders wait <order_number> [seconds]
//! DEX_SERVER_ADDRESS defaults to 127.0.0.1:8801.
mod flow;

use std::sync::Arc;
use std::thread;
use std::time::Duration;

use dex_sdk::*;
use flow::*;

fn cache(dir: std::path::PathBuf) -> Result<Arc<BlobCache>, Box<dyn std::error::Error>> {
    Ok(Arc::new(BlobCache::open(BlobCacheConfig::new(dir, 64 * 1024 * 1024, 10_000)?)?))
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt().init();
    let args: Vec<String> = std::env::args().collect();
    let addr = std::env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".into());
    let dir = std::env::temp_dir().join(format!("print-orders-cache-{}", std::process::id()));
    let cache = cache(dir.clone())?;
    let registry = create_registry()?;
    let cmd = args.get(1).map(String::as_str).unwrap_or("");
    if cmd == "worker" {
        let worker = Arc::new(Worker::try_new(
            registry,
            Arc::clone(&cache),
            WorkerOptions::new()
                .server_address(&addr)
                .pull(PullWorkerOptions::new().max_concurrent_tasks(256)),
        )?);
        let w = Arc::clone(&worker);
        let t = thread::spawn(move || w.start());
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
        rt.block_on(async {
            tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await
        })??;
        eprintln!("worker ready");
        t.join().expect("worker thread")?;
        cache.close()?;
        return Ok(());
    }
    let client = Client::try_new(registry, Arc::clone(&cache), ClientOptions::new().server_address(&addr))?;
    let result: Result<(), Box<dyn std::error::Error>> = (|| {
        match cmd {
            "start" => {
                let order: PrintOrder =
                    serde_json::from_str(&std::fs::read_to_string(args.get(2).ok_or("order.json")?)?)?;
                if order.photos.is_empty() || order.photos.len() > 200 {
                    return Err("an order needs 1 to 200 photos".into());
                }
                let id = order.order_number.clone();
                let run = client.start_flow_with_options(
                    &PrintOrderFlow::default(),
                    &id,
                    order,
                    StartFlowOptions::new().request_id(&id).ignore_already_started(true),
                )?;
                println!("started {id} run {run}");
            }
            "status" | "wait" => {
                let id = args.get(2).ok_or("order_number")?;
                if cmd == "wait" {
                    let secs = args.get(3).and_then(|s| s.parse().ok()).unwrap_or(300);
                    let _ = client.wait_for_flow_with_timeout(id, Duration::from_secs(secs));
                }
                let (status, summary) = client.get_attributes(id, (&ORDER_STATUS, &PACKING_SUMMARY))?;
                println!(
                    "{}",
                    serde_json::json!({
                        "order_number": id,
                        "status": status.unwrap_or_else(|| "unknown".into()),
                        "packing_summary": summary,
                    })
                );
            }
            _ => return Err("usage: worker | start <order.json> | status <order> | wait <order> [secs]".into()),
        }
        Ok(())
    })();
    cache.close()?;
    let _ = std::fs::remove_dir_all(dir);
    result
}
