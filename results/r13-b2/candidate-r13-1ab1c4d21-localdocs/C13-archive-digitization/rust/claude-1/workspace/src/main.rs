//! Minimal controller: `worker` runs the Dex Worker; `start`, `stop`, `status`, `wait`
//! are the user actions and the state read.
mod flow;

use std::sync::Arc;
use std::thread;
use std::time::Duration;

use dex_sdk::*;
use flow::*;

fn server_address() -> String {
    std::env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".into())
}

fn cache() -> Result<Arc<BlobCache>, Box<dyn std::error::Error>> {
    let dir = std::env::var("DIGITIZATION_CACHE_DIR").unwrap_or_else(|_| ".local/cache".into());
    Ok(Arc::new(BlobCache::open(BlobCacheConfig::new(dir, 64 * 1024 * 1024, 10_000)?)?))
}

fn flow_id(collection: &str) -> String {
    format!("digitization-{collection}")
}

fn run_worker() -> Result<(), Box<dyn std::error::Error>> {
    let cache = cache()?;
    let worker = Arc::new(Worker::try_new(
        create_registry()?,
        Arc::clone(&cache),
        WorkerOptions::new()
            .server_address(server_address())
            .pull(PullWorkerOptions::new().max_concurrent_tasks(16)),
    )?);
    let running = Arc::clone(&worker);
    let handle = thread::spawn(move || running.start());
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
    rt.block_on(async { tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await })??;
    eprintln!("worker registered (pid {})", std::process::id());
    handle.join().map_err(|_| "worker thread panicked")??;
    cache.close()?;
    Ok(())
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt().init();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let usage = "usage: digitization worker | start <collection> <boxes> | stop <collection> [ocr|color|both] | status <collection> | wait <collection>";
    let cmd = args.first().ok_or(usage)?.as_str();
    if cmd == "worker" {
        return run_worker();
    }
    let cache = cache()?;
    let client = Client::try_new(create_registry()?, Arc::clone(&cache), ClientOptions::new().server_address(server_address()))?;
    let collection = args.get(1).ok_or(usage)?;
    let id = flow_id(collection);
    match cmd {
        "start" => {
            let boxes: u32 = args.get(2).ok_or(usage)?.parse()?;
            // Stable request ID: repeating the same start is a no-op, never a second run.
            let options = StartFlowOptions::new()
                .request_id(format!("start-{collection}"))
                .ignore_already_started(true);
            let run = client.start_flow_with_options(
                &DigitizationFlow::default(),
                &id,
                DigitizationRequest { collection_id: collection.clone(), box_count: boxes },
                options,
            )?;
            println!("{{\"flow_id\":\"{id}\",\"run_id\":\"{run}\"}}");
        }
        "stop" => {
            let which = args.get(2).map(String::as_str).unwrap_or("both");
            let request = StopRequest {
                ocr: matches!(which, "ocr" | "both"),
                color_correction: matches!(which, "color" | "both"),
            };
            client.invoke_rpc(&id, STOP_DIGITIZATION, request)?;
            println!("stop requested: {which}");
        }
        "status" => {
            let s = client.invoke_rpc_without_input(&id, GET_DIGITIZATION_STATUS)?;
            println!("{}", serde_json::to_string_pretty(&s)?);
        }
        "wait" => loop {
            let s = client.invoke_rpc_without_input(&id, GET_DIGITIZATION_STATUS)?;
            println!("{}", serde_json::to_string(&s)?);
            if s.ocr.status != "running" && s.color_correction.status != "running" {
                break;
            }
            thread::sleep(Duration::from_secs(10));
        },
        _ => return Err(usage.into()),
    }
    cache.close()?;
    Ok(())
}
