//! Minimal controller.
//!
//! usage (DEX_SERVER defaults to http://127.0.0.1:8801):
//!   print-orders serve                                  run the Worker
//!   print-orders submit <order-id> <photo:size:paper>...  start an order (idempotent)
//!   print-orders status <order-id>                      rendering / ready + packing summary
//!   print-orders demo                                   Worker + submit + wait + status

mod flow;
mod render_service;

use std::sync::Arc;
use std::thread;
use std::time::Duration;

use dex_sdk::{
    BlobCache, BlobCacheConfig, Client, ClientOptions, PullWorkerOptions, SdkError, StartFlowOptions,
    Worker, WorkerOptions,
};
use flow::{Photo, PrintOrderFlow, PrintOrderRequest, ORDER_STATUS, PACKING_SUMMARY};

type AnyResult<T> = Result<T, Box<dyn std::error::Error>>;

fn flow_id(order_id: &str) -> String {
    format!("print-order-{order_id}")
}

fn open_cache() -> AnyResult<Arc<BlobCache>> {
    let dir = std::env::temp_dir().join(format!("print-orders-cache-{}", std::process::id()));
    Ok(Arc::new(BlobCache::open(BlobCacheConfig::new(dir, 64 * 1024 * 1024, 10_000)?)?))
}

fn server() -> String {
    std::env::var("DEX_SERVER").unwrap_or_else(|_| "http://127.0.0.1:8801".to_string())
}

fn make_client(cache: &Arc<BlobCache>) -> AnyResult<Client> {
    Ok(Client::try_new(
        flow::create_registry()?,
        Arc::clone(cache),
        ClientOptions::new().server_address(server()),
    )?)
}

fn start_worker(
    cache: &Arc<BlobCache>,
) -> AnyResult<(Arc<Worker>, thread::JoinHandle<dex_sdk::SdkResult<()>>)> {
    let worker = Arc::new(Worker::try_new(
        flow::create_registry()?,
        Arc::clone(cache),
        WorkerOptions::new()
            .server_address(server())
            .pull(PullWorkerOptions::new().max_concurrent_tasks(64)),
    )?);
    let running = Arc::clone(&worker);
    let handle = thread::spawn(move || running.start());
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
    runtime.block_on(async {
        tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await
    })??;
    Ok((worker, handle))
}

/// "Submit an order": stable Flow ID per order, stable request ID, so a
/// repeated submit returns the same run.
fn submit(client: &Client, order_id: &str, photos: Vec<Photo>) -> Result<String, SdkError> {
    let request = PrintOrderRequest { order_id: order_id.to_string(), photos };
    let options = StartFlowOptions::new()
        .request_id(format!("submit-{order_id}"))
        .ignore_already_started(true);
    client.start_flow_with_options(&PrintOrderFlow::default(), &flow_id(order_id), request, options)
}

/// "Read an order": rendering/ready and the packing summary once ready.
fn status(client: &Client, order_id: &str) -> Result<String, SdkError> {
    match client.get_attributes(&flow_id(order_id), (&ORDER_STATUS, &PACKING_SUMMARY)) {
        Ok((status, summary)) => {
            let status = status.unwrap_or_else(|| "rendering".to_string());
            let mut text = format!("order {order_id}: {status}");
            if let Some(summary) = summary {
                text.push_str(&format!("\n{summary:#?}"));
            }
            Ok(text)
        }
        Err(SdkError::FlowNotFound { .. }) => Ok(format!("order {order_id}: not found")),
        Err(error) => Err(error),
    }
}

fn parse_photo(arg: &str) -> Result<Photo, String> {
    let parts: Vec<&str> = arg.split(':').collect();
    match parts.as_slice() {
        [id, size, paper] => Ok(Photo {
            photo_id: id.to_string(),
            print_size: size.to_string(),
            paper_type: paper.to_string(),
        }),
        _ => Err(format!("photo '{arg}' must be photo-id:size:paper")),
    }
}

fn main() -> AnyResult<()> {
    tracing_subscriber::fmt().init();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let cache = open_cache()?;
    match args.first().map(String::as_str) {
        Some("serve") => {
            let (_worker, handle) = start_worker(&cache)?;
            handle.join().expect("Worker thread panicked")?;
        }
        Some("submit") if args.len() >= 3 => {
            let photos = args[2..].iter().map(|a| parse_photo(a)).collect::<Result<Vec<_>, _>>()?;
            let run_id = submit(&make_client(&cache)?, &args[1], photos)?;
            println!("submitted order {} (run {run_id})", args[1]);
        }
        Some("status") if args.len() == 2 => {
            println!("{}", status(&make_client(&cache)?, &args[1])?);
        }
        Some("demo") => {
            let (worker, handle) = start_worker(&cache)?;
            let client = make_client(&cache)?;
            let photos = ["a:10x15:glossy", "b:13x18:matte", "c:20x30:glossy"]
                .iter()
                .map(|a| parse_photo(a))
                .collect::<Result<Vec<_>, _>>()?;
            submit(&client, "demo-1", photos)?;
            println!("{}", status(&client, "demo-1")?);
            client.wait_for_flow_with_timeout(&flow_id("demo-1"), Duration::from_secs(60))?;
            println!("{}", status(&client, "demo-1")?);
            worker.stop();
            handle.join().expect("Worker thread panicked")?;
        }
        _ => {
            eprintln!("usage: print-orders serve | submit <order-id> <photo:size:paper>... | status <order-id> | demo");
            std::process::exit(2);
        }
    }
    cache.close()?;
    Ok(())
}
