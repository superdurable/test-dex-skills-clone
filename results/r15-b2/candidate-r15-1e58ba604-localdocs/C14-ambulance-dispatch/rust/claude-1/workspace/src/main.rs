mod flow;
mod http;

use dex_sdk::*;
use flow::*;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Arc;
use std::thread;
use std::time::Duration;

pub fn create_registry() -> SdkResult<Registry> {
    Registry::new().register(IncidentFlow::default())
}

fn flow_id(incident_number: &str) -> String {
    format!("incident-{incident_number}")
}

fn json_response(status: u16, body: Value) -> tiny_http::Response<std::io::Cursor<Vec<u8>>> {
    tiny_http::Response::from_string(body.to_string())
        .with_status_code(status)
        .with_header(tiny_http::Header::from_bytes("Content-Type", "application/json").unwrap())
}

fn start_incident(client: &Client, body: &str) -> (u16, Value) {
    let request: IncidentRequest = match serde_json::from_str(body) {
        Ok(r) => r,
        Err(e) => return (400, json!({"error": format!("expected {{incident_number, address}}: {e}")})),
    };
    if request.incident_number.trim().is_empty()
        || request.address.trim().is_empty()
        || request.incident_number.contains('/')
    {
        return (400, json!({"error": "incident_number and address are required"}));
    }
    let id = flow_id(&request.incident_number);
    // The request ID derives from the incident number: a repeated report is the same start.
    let options = StartFlowOptions::new()
        .request_id(format!("report-{}", request.incident_number))
        .ignore_already_started(true);
    match client.start_flow_with_options(&IncidentFlow::default(), &id, request.clone(), options) {
        Ok(run_id) => (202, json!({"flow_id": id, "run_id": run_id, "incident_number": request.incident_number})),
        Err(e) => (500, json!({"error": e.to_string()})),
    }
}

fn read_incident(client: &Client, incident_number: &str) -> (u16, Value) {
    let id = flow_id(incident_number);
    match client.invoke_rpc_without_input(&id, GET_INCIDENT) {
        Ok(view) => {
            let flow_status = client
                .describe_flow(&id)
                .map(|i| format!("{:?}", i.status))
                .unwrap_or_else(|_| "unknown".into());
            let mut v = serde_json::to_value(view).unwrap_or(Value::Null);
            v["flow_status"] = json!(flow_status);
            (200, v)
        }
        Err(SdkError::FlowNotFound { .. }) => (404, json!({"error": "unknown incident"})),
        Err(e) => (500, json!({"error": e.to_string()})),
    }
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt().init();
    let server = std::env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".into());
    let listen = std::env::var("CONTROLLER_ADDR").unwrap_or_else(|_| "127.0.0.1:8080".into());
    let cache_dir = PathBuf::from(std::env::var("CACHE_DIR").unwrap_or_else(|_| "./.cache".into()));
    let _ = http::base_url(); // fail fast when the services URL is missing

    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(cache_dir, 64 * 1024 * 1024, 10_000)?)?);
    let registry = create_registry()?;
    let worker = Arc::new(Worker::try_new(
        registry.clone(),
        Arc::clone(&cache),
        WorkerOptions::new()
            .server_address(&server)
            .pull(PullWorkerOptions::new().max_concurrent_tasks(32)),
    )?);
    let running = Arc::clone(&worker);
    let worker_thread = thread::spawn(move || running.start());
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
    rt.block_on(async { tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await })??;
    let client = Arc::new(Client::try_new(
        registry,
        Arc::clone(&cache),
        ClientOptions::new().server_address(&server),
    )?);

    let http = tiny_http::Server::http(&listen).map_err(|e| e.to_string())?;
    println!("controller listening on http://{listen}");
    for mut request in http.incoming_requests() {
        let client = Arc::clone(&client);
        thread::spawn(move || {
            let mut body = String::new();
            let _ = request.as_reader().read_to_string(&mut body);
            let method = request.method().as_str().to_string();
            let url = request.url().split('?').next().unwrap_or("").to_string();
            let (status, out) = match (method.as_str(), url.as_str()) {
                ("GET", "/health") => (200, json!({"ok": true})),
                ("POST", "/incidents") => start_incident(&client, &body),
                ("GET", p) if p.starts_with("/incidents/") => read_incident(&client, &p["/incidents/".len()..]),
                _ => (404, json!({"error": "not found"})),
            };
            let _ = request.respond(json_response(status, out));
        });
    }
    worker.stop();
    let _ = worker_thread.join();
    cache.close()?;
    Ok(())
}
