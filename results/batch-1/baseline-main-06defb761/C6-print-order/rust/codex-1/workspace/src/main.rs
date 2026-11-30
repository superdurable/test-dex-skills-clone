use dex_sdk::{
    BlobCache, BlobCacheConfig, Client, ClientOptions, IdReusePolicy, PullWorkerOptions, Registry,
    StartFlowOptions, Worker, WorkerOptions,
};
use photo_orders::{Order, OrderFlow, OrderState, STATE};
use sha2::{Digest, Sha256};
use std::{error::Error, io, sync::Arc, thread, time::Duration};

fn main() -> Result<(), Box<dyn Error>> {
    tracing_subscriber::fmt().with_writer(io::stderr).init();
    let args: Vec<String> = std::env::args().collect();
    let command = args.get(1).map(String::as_str).unwrap_or("");
    if !matches!(command, "worker" | "start" | "read") {
        return Err(
            "usage: photo-orders worker | start ORDER_ID ORDER.json | read ORDER_ID".into(),
        );
    }
    let server =
        std::env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".to_owned());
    let registry = Registry::new().register(OrderFlow::default())?;
    let cache_path =
        std::env::temp_dir().join(format!("photo-orders-cache-{}", std::process::id()));
    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(
        &cache_path,
        64 * 1024 * 1024,
        10_000,
    )?)?);
    if command == "worker" {
        let worker = Arc::new(Worker::try_new(
            registry,
            Arc::clone(&cache),
            WorkerOptions::new()
                .server_address(&server)
                .pull(PullWorkerOptions::new().max_concurrent_tasks(256)),
        )?);
        let running = Arc::clone(&worker);
        let handle = thread::spawn(move || running.start());
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?;
        let outcome = runtime.block_on(async {
            tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await??;
            eprintln!("Worker ready; press Ctrl+C to stop");
            tokio::signal::ctrl_c().await?;
            Ok::<(), Box<dyn Error>>(())
        });
        worker.stop();
        let stopped = handle.join().map_err(|_| "worker thread panicked")?;
        outcome?;
        stopped?;
    } else {
        let id = args.get(2).ok_or("missing order ID")?;
        if id.is_empty() {
            return Err("order ID must not be empty".into());
        }
        let client = Client::try_new(
            registry,
            Arc::clone(&cache),
            ClientOptions::new().server_address(&server),
        )?;
        if command == "start" {
            let path = args.get(3).ok_or("missing order JSON path")?;
            let order: Order = serde_json::from_slice(&std::fs::read(path)?)?;
            if !(1..=200).contains(&order.photos.len())
                || order.photos.iter().any(|p| {
                    p.photo_id.is_empty() || p.print_size.is_empty() || p.paper_type.is_empty()
                })
            {
                return Err("order must contain 1 to 200 photos, each with nonempty photo_id, print_size and paper_type".into());
            }
            let digest = Sha256::digest(serde_json::to_vec(&order)?);
            let request_id = format!("start-{digest:x}");
            client.start_flow_with_options(
                &OrderFlow::default(),
                id,
                order,
                StartFlowOptions::new()
                    .id_reuse_policy(IdReusePolicy::Disallow)
                    .request_id(request_id)
                    .ignore_already_started(true)
                    .initial_attribute(&STATE, OrderState::Rendering),
            )?;
            println!("{}", serde_json::json!({"order_id": id, "accepted": true}));
        } else {
            let (state,) = client.get_attributes(id, (&STATE,))?;
            println!(
                "{}",
                serde_json::to_string_pretty(&state.ok_or("order state is missing")?)?
            );
        }
    }
    cache.close()?;
    Ok(())
}
