//! Controller: `worker` runs the process; `report`, `status`, `wait` are the user actions/reads.
mod dispatch;
mod http;
mod registry;

use dex_sdk::*;
use dispatch::flow::*;
use std::sync::Arc;
use std::time::Duration;

fn flow_id(incident: &str) -> String {
    format!("incident-{incident}")
}

fn runtime(
    server: &str,
) -> Result<(Arc<Worker>, Client, Arc<BlobCache>), Box<dyn std::error::Error>> {
    // One cache directory per process; the worker keeps a stable one, the others are per-pid.
    let default = if std::env::args().nth(1).as_deref() == Some("worker") {
        ".local/blob-cache-worker".to_string()
    } else {
        std::env::temp_dir().join(format!("dispatch-center-{}", std::process::id())).to_string_lossy().into_owned()
    };
    let dir = std::env::var("DISPATCH_CACHE_DIR").unwrap_or(default);
    std::fs::create_dir_all(&dir)?;
    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(dir, 64 << 20, 10_000)?)?);
    let registry = registry::create_registry()?;
    let worker = Arc::new(Worker::try_new(
        registry.clone(),
        Arc::clone(&cache),
        WorkerOptions::new()
            .server_address(server)
            .pull(PullWorkerOptions::new().max_concurrent_tasks(32)),
    )?);
    let client = Client::try_new(registry, Arc::clone(&cache), ClientOptions::new().server_address(server))?;
    Ok((worker, client, cache))
}

fn view(client: &Client, incident: &str) -> Result<serde_json::Value, SdkError> {
    let id = flow_id(incident);
    let (status, location, dispatched, gave_up) =
        client.get_attributes(&id, (&STATUS, &LOCATION, &DISPATCHED, &GAVE_UP))?;
    let info = client.describe_flow(&id)?;
    Ok(serde_json::json!({
        "incident_number": incident,
        "flow_status": format!("{:?}", info.status),
        "status": status,
        "location_used": location,   // includes the provider that found it
        "providers_given_up": gave_up.unwrap_or_default(),
        "dispatched_crews": dispatched.unwrap_or_default(),
    }))
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt().init();
    let args: Vec<String> = std::env::args().collect();
    let server = std::env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".into());
    let usage = "usage: dispatch-center worker | report <incident> <address> | status <incident> | wait <incident> [secs]";
    let cmd = args.get(1).map(String::as_str).ok_or(usage)?;
    let (worker, client, cache) = runtime(&server)?;
    match cmd {
        "worker" => {
            let w = Arc::clone(&worker);
            let t = std::thread::spawn(move || w.start());
            let rt = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
            rt.block_on(async { tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await })??;
            println!("worker ready");
            t.join().expect("worker thread")?;
        }
        "report" => {
            let (incident, address) = (args.get(2).ok_or(usage)?, args.get(3).ok_or(usage)?);
            let opts = StartFlowOptions::new()
                .request_id(format!("report-{incident}"))
                .ignore_already_started(true)
                .timeout(Duration::from_secs(6 * 3600));
            let run = client.start_flow_with_options(
                &IncidentDispatchFlow::default(),
                &flow_id(incident),
                IncidentReport { incident_number: incident.clone(), address: address.clone() },
                opts,
            )?;
            println!("{}", serde_json::json!({"flow_id": flow_id(incident), "run_id": run}));
        }
        "status" => println!("{}", serde_json::to_string_pretty(&view(&client, args.get(2).ok_or(usage)?)?)?),
        "wait" => {
            let incident = args.get(2).ok_or(usage)?;
            let secs = args.get(3).and_then(|s| s.parse().ok()).unwrap_or(600);
            match client.wait_for_flow_with_timeout(&flow_id(incident), Duration::from_secs(secs)) {
                Ok(_) | Err(SdkError::RequestTimeout { .. }) | Err(SdkError::LongPollTimeout { .. }) => {}
                Err(e) => return Err(e.into()),
            }
            println!("{}", serde_json::to_string_pretty(&view(&client, incident)?)?);
        }
        _ => return Err(usage.into()),
    }
    cache.close()?;
    Ok(())
}
