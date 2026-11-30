mod flow;
use dex_sdk::{
    BlobCache, BlobCacheConfig, Client, ClientOptions, IdReusePolicy, PullWorkerOptions, Registry,
    StartFlowOptions, Worker, WorkerOptions,
};
use flow::{Prescription, PrescriptionReminders, REFILL, STATE, STOP};
use std::{path::PathBuf, sync::Arc, time::Duration};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .init();
    let args: Vec<String> = std::env::args().collect();
    let usage = "usage: pharmacy-reminders worker | start ID REQUEST_ID PHONE 'YYYY-MM-DD HH:MM Area/City' | refill ID | stop ID | state ID";
    let command = args.get(1).ok_or(usage)?;
    let address = std::env::var("DEX_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".into());
    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(
        PathBuf::from(format!("/tmp/pharmacy-dex-cache-{}", std::process::id())),
        64 * 1024 * 1024,
        10_000,
    )?)?);
    let registry = Registry::new().register(PrescriptionReminders::default())?;
    if command == "worker" {
        let worker = Arc::new(Worker::try_new(
            registry,
            Arc::clone(&cache),
            WorkerOptions::new()
                .server_address(&address)
                .pull(PullWorkerOptions::new().max_concurrent_tasks(16)),
        )?);
        let runner = Arc::clone(&worker);
        let thread = std::thread::spawn(move || runner.start());
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?
            .block_on(async {
                tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await
            })??;
        eprintln!("Worker registered at {address}; press Enter to stop.");
        let mut line = String::new();
        std::io::stdin().read_line(&mut line)?;
        worker.stop();
        thread.join().map_err(|_| "worker panicked")??;
    } else {
        let client = Client::try_new(
            registry,
            Arc::clone(&cache),
            ClientOptions::new().server_address(&address),
        )?;
        let id = args.get(2).ok_or(usage)?;
        match command.as_str() {
            "start" if args.len() == 6 => {
                let p = Prescription {
                    phone: args[4].clone(),
                    chosen_time: args[5].clone(),
                };
                let opts = StartFlowOptions::new()
                    .request_id(&args[3])
                    .ignore_already_started(true)
                    .id_reuse_policy(IdReusePolicy::Disallow);
                let result = client.start_flow_with_options(
                    &PrescriptionReminders::default(),
                    id,
                    p,
                    opts,
                )?;
                println!("{result}");
            }
            "refill" => {
                client.invoke_rpc_without_input(id, REFILL)?;
                println!("refill recorded");
            }
            "stop" => {
                client.invoke_rpc_without_input(id, STOP)?;
                println!("stop recorded");
            }
            "state" => {
                let (state,) = client.get_attributes(id, (&*STATE,))?;
                println!("{}", serde_json::to_string_pretty(&state)?);
            }
            _ => return Err(usage.into()),
        }
    }
    cache.close()?;
    Ok(())
}
