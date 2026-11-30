//! Minimal controller: `worker` runs the Dex Worker; the other subcommands are the user actions.
//!   pharmacy-reminders worker
//!   pharmacy-reminders start <prescription-id> <phone> "<first reminder text>"
//!   pharmacy-reminders refill <prescription-id>
//!   pharmacy-reminders stop-reply <prescription-id>
//!   pharmacy-reminders status <prescription-id>
mod flow;

use std::sync::Arc;
use std::thread;
use std::time::Duration;

use dex_sdk::*;
use flow::*;

type BoxErr = Box<dyn std::error::Error>;

fn server_address() -> String {
    std::env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".to_string())
}

fn cache() -> Result<Arc<BlobCache>, BoxErr> {
    let dir = std::env::var("REMINDERS_CACHE_DIR").unwrap_or_else(|_| "./.blob-cache".to_string());
    Ok(Arc::new(BlobCache::open(BlobCacheConfig::new(std::path::PathBuf::from(dir), 64 * 1024 * 1024, 10_000)?)?))
}

fn flow_id(prescription_id: &str) -> String {
    format!("rx-{prescription_id}")
}

fn client() -> Result<Client, BoxErr> {
    Ok(Client::try_new(create_registry()?, cache()?, ClientOptions::new().server_address(server_address()))?)
}

fn main() -> Result<(), BoxErr> {
    tracing_subscriber::fmt().init();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let cmd = args.first().map(String::as_str).unwrap_or("");
    match (cmd, args.len()) {
        ("worker", _) => tokio::runtime::Runtime::new()?.block_on(run_worker()),
        ("start", 4) => {
            let c = client()?;
            let request = PrescriptionRequest {
                prescription_id: args[1].clone(),
                phone_number: args[2].clone(),
                first_reminder_text: args[3].clone(),
            };
            // Request ID = prescription, so a repeated start is a no-op.
            let opts = StartFlowOptions::new().request_id(format!("start-{}", args[1])).ignore_already_started(true);
            let run = c.start_flow_with_options(&PrescriptionReminderFlow::default(), &flow_id(&args[1]), request, opts)?;
            println!("started flow {} run {run}", flow_id(&args[1]));
            Ok(())
        }
        ("refill", 2) => end(&args[1], REASON_REFILLED),
        ("stop-reply", 2) => end(&args[1], REASON_STOP_REPLY),
        ("status", 2) => {
            let c = client()?;
            let state = c.invoke_rpc_without_input(&flow_id(&args[1]), GET_REMINDER_STATE)?;
            println!("{}", serde_json::to_string_pretty(&state)?);
            Ok(())
        }
        _ => {
            eprintln!("usage: worker | start <id> <phone> <text> | refill <id> | stop-reply <id> | status <id>");
            std::process::exit(2);
        }
    }
}

fn end(prescription_id: &str, reason: &str) -> Result<(), BoxErr> {
    let c = client()?;
    let id = flow_id(prescription_id);
    // A lock conflict means a reminder decision is committing right now; back off and retry.
    let mut delay = Duration::from_millis(100);
    for _ in 0..12 {
        match c.invoke_rpc(&id, END_REMINDERS, reason.to_string()) {
            Ok(effective) => {
                println!("reminders ended by: {effective}");
                return Ok(());
            }
            Err(SdkError::RpcLockConflict { .. }) => {
                thread::sleep(delay);
                delay = (delay * 2).min(Duration::from_secs(2));
            }
            Err(SdkError::FlowNotActiveOrNotFound { .. }) | Err(SdkError::FlowNotFound { .. }) => {
                // Run already closed: someone ended it first. Report the recorded reason.
                let state = c.invoke_rpc_without_input(&id, GET_REMINDER_STATE)?;
                println!("reminders already ended by: {}", state.ended_by.unwrap_or_default());
                return Ok(());
            }
            Err(e) => return Err(e.into()),
        }
    }
    Err("busy, try again".into())
}

async fn run_worker() -> Result<(), BoxErr> {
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
    tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await??;
    println!("worker ready");
    tokio::signal::ctrl_c().await?;
    worker.stop();
    if let Err(e) = handle.join().expect("worker thread") {
        tracing::error!(error = %e, "worker stopped with error");
    }
    cache.close()?;
    Ok(())
}
