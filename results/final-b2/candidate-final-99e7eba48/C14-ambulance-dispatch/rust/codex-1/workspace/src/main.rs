mod flow;
use dex_sdk::{
    BlobCache, BlobCacheConfig, Client, ClientOptions, IdReusePolicy, PullWorkerOptions, Registry,
    StartFlowOptions, Worker, WorkerOptions,
};
use flow::{DispatchFlow, Incident, STATE};
use std::{error::Error, path::PathBuf, sync::Arc, time::Duration};

fn main() -> Result<(), Box<dyn Error>> {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .init();
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 3 {
        return Err("usage: ambulance-dispatch start INCIDENT ADDRESS | read INCIDENT".into());
    }
    let server = std::env::var("DEX_SERVER").unwrap_or_else(|_| "127.0.0.1:8801".into());
    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(
        PathBuf::from(".dex-cache"),
        64 * 1024 * 1024,
        10000,
    )?)?);
    let registry = Registry::new().register(DispatchFlow::default())?;
    let worker = Arc::new(Worker::try_new(
        registry.clone(),
        Arc::clone(&cache),
        WorkerOptions::new()
            .server_address(&server)
            .pull(PullWorkerOptions::new().max_concurrent_tasks(16)),
    )?);
    let client = Client::try_new(
        registry,
        Arc::clone(&cache),
        ClientOptions::new().server_address(&server),
    )?;
    let w = Arc::clone(&worker);
    let thread = std::thread::spawn(move || w.start());
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    runtime.block_on(async {
        tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await
    })??;
    let flow_id = format!("incident-{}", args[2]);
    let result: Result<(), Box<dyn Error>> = (|| {
        match args[1].as_str() {
            "start" if args.len() == 4 => {
                let incident = Incident {
                    number: args[2].clone(),
                    address: args[3].clone(),
                };
                let run = client.start_flow_with_options(
                    &DispatchFlow::default(),
                    &flow_id,
                    incident,
                    StartFlowOptions::new()
                        .request_id(format!("start-{}", args[2]))
                        .id_reuse_policy(IdReusePolicy::Disallow)
                        .ignore_already_started(true),
                )?;
                println!("flow={flow_id} run={run}");
                let outcome =
                    client.wait_for_flow_with_timeout(&flow_id, Duration::from_secs(60))?;
                println!("status={:?}", outcome.status());
                let (state,) = client.get_attributes(&flow_id, (&*STATE,))?;
                println!("{}", serde_json::to_string_pretty(&state)?);
            }
            "read" => {
                let (state,) = client.get_attributes(&flow_id, (&*STATE,))?;
                println!("{}", serde_json::to_string_pretty(&state)?);
            }
            _ => {
                return Err(
                    "usage: ambulance-dispatch start INCIDENT ADDRESS | read INCIDENT".into(),
                );
            }
        }
        Ok(())
    })();
    worker.stop();
    thread.join().map_err(|_| "worker panicked")??;
    cache.close()?;
    result
}
