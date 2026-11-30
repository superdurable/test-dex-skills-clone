mod flow;

use dex_sdk::{
    BlobCache, BlobCacheConfig, Client, ClientOptions, IdReusePolicy, PullWorkerOptions, Registry,
    StartFlowOptions, Worker, WorkerOptions,
};
use flow::{END_REMINDERS, PrescriptionFlow, PrescriptionInput, STATE};
use sha2::{Digest, Sha256};
use std::{
    env,
    io::{self, BufRead},
    path::PathBuf,
    sync::Arc,
    thread,
    time::Duration,
};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt().with_writer(io::stderr).init();
    let address = env::var("DEX_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".into());
    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(
        PathBuf::from(".dex-cache"),
        64 * 1024 * 1024,
        10_000,
    )?)?);
    let registry = Registry::new().register(PrescriptionFlow::default())?;
    let worker = Arc::new(Worker::try_new(
        registry.clone(),
        Arc::clone(&cache),
        WorkerOptions::new()
            .server_address(&address)
            .pull(PullWorkerOptions::new().max_concurrent_tasks(16)),
    )?);
    let client = Client::try_new(
        registry,
        Arc::clone(&cache),
        ClientOptions::new().server_address(&address),
    )?;
    let running = Arc::clone(&worker);
    let handle = thread::spawn(move || running.start());
    tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()?
        .block_on(async {
            tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await
        })??;
    eprintln!("Ready. Enter one JSON command per line; see README.md.");
    for line in io::stdin().lock().lines() {
        let result = (|| -> Result<serde_json::Value, Box<dyn std::error::Error>> {
            let command: serde_json::Value = serde_json::from_str(&line?)?;
            let id = command["id"].as_str().ok_or("missing id")?;
            let flow_id = format!("prescription-{id}");
            match command["action"].as_str().ok_or("missing action")? {
                "start" => {
                    let input = PrescriptionInput {
                        chosen_time: command["chosen_time"]
                            .as_str()
                            .ok_or("missing chosen_time")?
                            .into(),
                        phone: command["phone"].as_str().ok_or("missing phone")?.into(),
                    };
                    let request_id =
                        format!("{:x}", Sha256::digest(serde_json::to_vec(&(id, &input))?));
                    let run = client.start_flow_with_options(
                        &PrescriptionFlow::default(),
                        &flow_id,
                        input,
                        StartFlowOptions::new()
                            .request_id(request_id)
                            .ignore_already_started(true)
                            .id_reuse_policy(IdReusePolicy::Disallow),
                    )?;
                    Ok(serde_json::json!({"flow_id":flow_id,"run_id":run}))
                }
                "refill" | "stop" => {
                    let reason = if command["action"] == "refill" {
                        flow::EndReason::Refilled
                    } else {
                        flow::EndReason::Stop
                    };
                    let outcome = client.invoke_rpc(&flow_id, END_REMINDERS, reason)?;
                    Ok(serde_json::to_value(outcome)?)
                }
                "state" => {
                    let (state,) = client.get_attributes(&flow_id, (&STATE,))?;
                    Ok(serde_json::to_value(state)?)
                }
                _ => Err("unknown action".into()),
            }
        })();
        match result {
            Ok(v) => println!("{v}"),
            Err(e) => println!("{}", serde_json::json!({"error":e.to_string()})),
        }
    }
    worker.stop();
    handle.join().map_err(|_| "worker thread panicked")??;
    cache.close()?;
    Ok(())
}
