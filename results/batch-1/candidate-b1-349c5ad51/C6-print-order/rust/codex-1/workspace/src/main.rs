mod flow;
use dex_blob_cache::{BlobCache, BlobCacheConfig};
use dex_sdk::{
    Client, ClientOptions, IdReusePolicy, PullWorkerOptions, Registry, StartFlowOptions, Worker,
    WorkerOptions,
};
use flow::{Order, OrderFlow, STATE};
use std::{env, error::Error, path::PathBuf, sync::Arc, thread, time::Duration};

// Submit: SERVER FLOW_ID REQUEST_ID ORDER_JSON; read: SERVER FLOW_ID.
fn main() -> Result<(), Box<dyn Error>> {
    tracing_subscriber::fmt().init();
    let args: Vec<_> = env::args().collect();
    if args.len() != 3 && args.len() != 5 {
        return Err("usage: photo-orders SERVER FLOW_ID [REQUEST_ID ORDER_JSON]".into());
    }
    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(
        PathBuf::from(".dex-cache"),
        64 * 1024 * 1024,
        10_000,
    )?)?);
    let registry = Registry::new().register(OrderFlow::default())?;
    let client = Client::try_new(
        registry.clone(),
        Arc::clone(&cache),
        ClientOptions::new().server_address(&args[1]),
    )?;
    if args.len() == 3 {
        let (state,) = client.get_attributes(&args[2], (&STATE,))?;
        println!("state={}", serde_json::to_string(&state)?);
        cache.close()?;
        return Ok(());
    }
    let order: Order = serde_json::from_str(&args[4])?;
    let worker = Arc::new(Worker::try_new(
        registry,
        Arc::clone(&cache),
        WorkerOptions::new()
            .server_address(&args[1])
            .pull(PullWorkerOptions::new().max_concurrent_tasks(256)),
    )?);
    let running = Arc::clone(&worker);
    let handle = thread::spawn(move || running.start());
    let result: Result<(), Box<dyn Error>> = (|| {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?
            .block_on(async {
                tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await
            })??;
        let run_id = client.start_flow_with_options(
            &OrderFlow::default(),
            &args[2],
            order,
            StartFlowOptions::new()
                .request_id(&args[3])
                .ignore_already_started(true)
                .id_reuse_policy(IdReusePolicy::Disallow),
        )?;
        println!("flow_id={} run_id={}", args[2], run_id);
        let (state,) = client.get_attributes(&args[2], (&STATE,))?;
        println!("current={}", serde_json::to_string(&state)?);
        let completed = client.wait_for_flow_with_timeout(&args[2], Duration::from_secs(7200))?;
        let (state,) = client.get_attributes(&args[2], (&STATE,))?;
        println!(
            "flow_status={:?} state={}",
            completed.status(),
            serde_json::to_string(&state)?
        );
        Ok(())
    })();
    worker.stop();
    handle.join().map_err(|_| "worker panicked")??;
    cache.close()?;
    result
}
