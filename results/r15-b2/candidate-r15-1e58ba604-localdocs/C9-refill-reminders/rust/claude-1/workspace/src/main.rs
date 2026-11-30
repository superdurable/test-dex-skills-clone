//! Controller and Worker for prescription refill reminders.
//!
//! Usage:
//!   refill-reminders worker                          run the Worker (long-lived)
//!   refill-reminders start <rx> <phone> <time text>  start reminders, e.g. "2026-12-01 09:00 Europe/Berlin"
//!   refill-reminders refill <rx>                     patient refilled the prescription
//!   refill-reminders stop <rx>                       patient replied STOP
//!   refill-reminders status <rx>                     print state as JSON
mod flow;
mod schedule;

use std::path::PathBuf;
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use dex_sdk::*;
use flow::*;

fn flow_id(prescription_id: &str) -> String {
    format!("rx-{prescription_id}")
}

fn server_address() -> String {
    std::env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".to_string())
}

fn gateway_url() -> String {
    std::env::var("DEX_TEST_SERVICES_URL").expect("DEX_TEST_SERVICES_URL must be set")
}

fn cache(name: &str) -> Result<Arc<BlobCache>, Box<dyn std::error::Error>> {
    let base = std::env::var("REMINDERS_CACHE_DIR").unwrap_or_else(|_| ".local/cache".to_string());
    let dir = PathBuf::from(base).join(format!("{name}-{}", std::process::id()));
    std::fs::create_dir_all(&dir)?;
    Ok(Arc::new(BlobCache::open(BlobCacheConfig::new(dir, 64 * 1024 * 1024, 10_000)?)?))
}

fn client_registry() -> SdkResult<Registry> {
    Registry::new().register(ReminderFlow::new(None, gateway_url()))
}

fn make_client(cache: &Arc<BlobCache>) -> Result<Arc<Client>, Box<dyn std::error::Error>> {
    Ok(Arc::new(Client::try_new(
        client_registry()?,
        Arc::clone(cache),
        ClientOptions::new().server_address(server_address()),
    )?))
}

fn run_worker() -> Result<(), Box<dyn std::error::Error>> {
    let cache = cache("worker")?;
    let client = make_client(&cache)?;
    let registry = Registry::new()
        .register(ReminderFlow::new(Some(Arc::clone(&client)), gateway_url()))?;
    let worker = Arc::new(Worker::try_new(
        registry,
        Arc::clone(&cache),
        WorkerOptions::new()
            .server_address(server_address())
            .pull(PullWorkerOptions::new().max_concurrent_tasks(16)),
    )?);
    let running = Arc::clone(&worker);
    let handle = thread::spawn(move || running.start());
    tokio::runtime::Builder::new_current_thread().enable_all().build()?.block_on(async {
        tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await
    })??;
    println!("worker ready");
    match handle.join() {
        Ok(result) => result?,
        Err(_) => return Err("worker thread panicked".into()),
    }
    cache.close()?;
    Ok(())
}

fn end_reminders(client: &Client, rx: &str, reason: &str) -> Result<(), Box<dyn std::error::Error>> {
    let id = flow_id(rx);
    // A lock conflict means the Flow is deciding right now: retry with backoff.
    let mut delay = Duration::from_millis(100);
    for _ in 0..10 {
        match client.invoke_rpc_with_options(
            &id,
            END_REMINDERS,
            reason.to_string(),
            RpcInvokeOptions::new().request_id(format!("end-{id}-{reason}")),
        ) {
            Ok(effective) => {
                println!("reminders ended by: {effective}");
                return Ok(());
            }
            Err(SdkError::RpcLockConflict { .. }) => {
                thread::sleep(delay);
                delay *= 2;
            }
            // Already closed: reminders already ended; status shows by whom.
            Err(SdkError::FlowNotActiveOrNotFound { .. }) => {
                println!("reminders were already ended");
                return Ok(());
            }
            Err(e) => return Err(e.into()),
        }
    }
    Err("flow busy, try again".into())
}

fn status(client: &Client, rx: &str) -> Result<(), Box<dyn std::error::Error>> {
    let id = flow_id(rx);
    let info = client.describe_flow(&id)?;
    let (ended_by, sent, failed, time_status, note, next_due, msg) = client.get_attributes(
        &id,
        (&ENDED_BY, &SENT_COUNT, &FAILED_COUNT, &TIME_STATUS, &TIME_NOTE, &NEXT_DUE, &LAST_MESSAGE_ID),
    )?;
    let out = serde_json::json!({
        "prescription_id": rx,
        "flow_status": format!("{:?}", info.status),
        "reminders_sent": sent.unwrap_or(0),
        "reminders_failed": failed.unwrap_or(0),
        "ended": ended_by.is_some(),
        "ended_by": ended_by,
        "first_time_unreadable": time_status.as_deref() == Some("unreadable"),
        "first_time_note": note,
        "next_reminder_due_unix": next_due,
        "last_message_id": msg,
    });
    println!("{}", serde_json::to_string_pretty(&out)?);
    Ok(())
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt().with_writer(std::io::stderr).init();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let usage = "usage: worker | start <rx> <phone> <time text> | refill <rx> | stop <rx> | status <rx>";
    let command = args.first().ok_or(usage)?.as_str();
    if command == "worker" {
        return run_worker();
    }
    let cache = cache("controller")?;
    let client = make_client(&cache)?;
    let result = match (command, &args[1..]) {
        ("start", [rx, phone, time @ ..]) if !time.is_empty() => {
            let request = ReminderRequest {
                prescription_id: rx.clone(),
                phone_number: phone.clone(),
                first_reminder_at: time.join(" "),
            };
            // The request ID makes a retried start return the same run.
            let run = client.start_flow_with_options(
                &ReminderFlow::new(None, gateway_url()),
                &flow_id(rx),
                request,
                StartFlowOptions::new()
                    .request_id(format!("start-{}", flow_id(rx)))
                    .ignore_already_started(true),
            );
            run.map(|run_id| println!("started run {run_id}")).map_err(Into::into)
        }
        ("refill", [rx]) => end_reminders(&client, rx, REASON_REFILLED),
        ("stop", [rx]) => end_reminders(&client, rx, REASON_STOP),
        ("status", [rx]) => status(&client, rx),
        _ => Err(usage.into()),
    };
    cache.close()?;
    result
}
