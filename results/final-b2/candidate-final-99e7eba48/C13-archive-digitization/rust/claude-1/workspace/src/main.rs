//! Minimal controller for the digitization process.
//!
//! digitization worker                                  run the Worker (keep running)
//! digitization start <collection> <customer> <boxes>   start a digitization
//! digitization stop <collection>                       stop it (archivist action)
//! digitization status <collection>                     read per-kind progress
//!
//! DEX_SERVER (default 127.0.0.1:8801) selects the Dex Server.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use dex_sdk::*;
use digitization::digitization::*;

fn server_address() -> String {
    std::env::var("DEX_SERVER").unwrap_or_else(|_| "127.0.0.1:8801".to_string())
}

fn cache() -> Result<Arc<BlobCache>, Box<dyn std::error::Error>> {
    let dir: PathBuf = std::env::temp_dir().join("digitization-blob-cache");
    Ok(Arc::new(BlobCache::open(BlobCacheConfig::new(dir, 64 * 1024 * 1024, 10_000)?)?))
}

fn client(cache: Arc<BlobCache>) -> Result<Client, Box<dyn std::error::Error>> {
    Ok(Client::try_new(
        create_registry()?,
        cache,
        ClientOptions::new().server_address(server_address()),
    )?)
}

/// One Flow per collection; the ID is derived from the collection, so a
/// collection is digitized once and a finished one is never reprocessed.
fn flow_id(collection_id: &str) -> String {
    format!("digitization-{collection_id}")
}

fn print_kind(name: &str, kind: &Option<KindProgress>) {
    match kind {
        None => println!("{name}: not started"),
        Some(k) => println!(
            "{name}: {}/{} boxes done, state {:?}, stopped early: {} ({})",
            k.boxes_done, k.total_boxes, k.state, k.stopped_early, k.detail
        ),
    }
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
    let thread = std::thread::spawn(move || running.start());
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
    let registered = runtime.block_on(async {
        tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await
    });
    match registered {
        Ok(Ok(())) => println!("worker ready"),
        other => {
            worker.stop();
            let _ = thread.join();
            return Err(format!("worker registration failed: {other:?}").into());
        }
    }
    runtime.block_on(tokio::signal::ctrl_c())?;
    worker.stop();
    thread.join().map_err(|_| "worker thread panicked")??;
    cache.close()?;
    Ok(())
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt().init();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let arg = |i: usize| args.get(i).map(String::as_str).ok_or("missing argument");
    match arg(0)? {
        "worker" => run_worker()?,
        "start" => {
            let request = DigitizationRequest {
                collection_id: arg(1)?.to_string(),
                customer_id: arg(2)?.to_string(),
                total_boxes: arg(3)?.parse()?,
            };
            if request.total_boxes > 2000 {
                return Err("a collection has at most 2000 boxes".into());
            }
            let id = flow_id(&request.collection_id);
            let client = client(cache()?)?;
            let options = StartFlowOptions::new()
                .request_id(id.clone())
                .ignore_already_started(true)
                .id_reuse_policy(IdReusePolicy::Disallow);
            let run_id = client.start_flow_with_options(&DigitizationFlow::default(), &id, request, options)?;
            println!("started {id} (run {run_id})");
        }
        "stop" => {
            let client = client(cache()?)?;
            match client.invoke_rpc_without_input(&flow_id(arg(1)?), STOP_DIGITIZATION) {
                Ok(()) => println!("stop requested; each kind finishes its current box"),
                Err(error) => println!("stop not applied (already finished?): {error}"),
            }
        }
        "status" => {
            let client = client(cache()?)?;
            // Attribute reads work while the Flow runs and after it closes.
            let (text, color, stop) = client.get_attributes(
                &flow_id(arg(1)?),
                (&TEXT_RECOGNITION_PROGRESS, &COLOR_CORRECTION_PROGRESS, &STOP_REQUESTED),
            )?;
            print_kind("text recognition", &text);
            print_kind("color correction", &color);
            println!("stop requested: {}", stop.unwrap_or(false));
        }
        other => return Err(format!("unknown command {other}").into()),
    }
    Ok(())
}
