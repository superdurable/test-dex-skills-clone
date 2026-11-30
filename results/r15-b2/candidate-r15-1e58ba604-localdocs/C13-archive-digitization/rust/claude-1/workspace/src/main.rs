mod flow;

use std::path::PathBuf;
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use dex_sdk::{
    BlobCache, BlobCacheConfig, Client, ClientOptions, FlowStatus, PullWorkerOptions, Registry,
    SdkError, SdkResult, StartFlowOptions, Worker, WorkerOptions,
};
use flow::*;
use serde::Deserialize;
use serde_json::json;
use tiny_http::{Method, Request, Response, Server};

const MAX_BOXES: u32 = 2000;

fn create_registry() -> SdkResult<Registry> {
    Registry::new().register(DigitizationFlow::default())
}

fn flow_id(collection_id: &str) -> String {
    format!("digitization-{collection_id}")
}

#[derive(Deserialize)]
struct StartBody {
    collection_id: String,
    box_count: u32,
}

#[derive(Deserialize)]
struct StopBody {
    #[serde(default = "all")]
    kind: String,
}
fn all() -> String {
    "all".into()
}

fn status_of(client: &Client, collection_id: &str) -> Result<serde_json::Value, (u16, String)> {
    let id = flow_id(collection_id);
    let info = match client.describe_flow(&id) {
        Ok(info) => info,
        Err(SdkError::FlowNotFound { .. }) => return Err((404, "no such digitization".into())),
        Err(e) => return Err((502, e.to_string())),
    };
    let (total, ocr_done, ocr_state, color_done, color_state) = client
        .get_attributes(&id, (&TOTAL_BOXES, &OCR_DONE, &OCR_STATE, &COLOR_DONE, &COLOR_STATE))
        .map_err(|e| (502, e.to_string()))?;
    let lane = |done: Option<u32>, state: Option<String>| {
        let state = state.unwrap_or_else(|| "starting".into());
        json!({
            "boxes_done": done.unwrap_or(0),
            "state": state,
            "stopped_early": state == STATE_STOPPED || state == STATE_FAILED,
        })
    };
    let finished = info.status != FlowStatus::Running;
    Ok(json!({
        "collection_id": collection_id,
        "total_boxes": total.unwrap_or(0),
        "finished": finished,
        "flow_status": format!("{:?}", info.status),
        "ocr": lane(ocr_done, ocr_state),
        "color_correction": lane(color_done, color_state),
    }))
}

fn handle(client: &Client, mut request: Request) {
    let method = request.method().clone();
    let url = request.url().to_string();
    let mut body = String::new();
    let _ = request.as_reader().read_to_string(&mut body);
    let parts: Vec<&str> = url.trim_matches('/').split('/').collect();
    let result: Result<(u16, serde_json::Value), (u16, String)> = match (&method, parts.as_slice()) {
        (Method::Post, ["digitizations"]) => (|| {
            let b: StartBody = serde_json::from_str(&body).map_err(|e| (400, e.to_string()))?;
            if b.collection_id.is_empty() || b.box_count > MAX_BOXES {
                return Err((400, format!("collection_id required, box_count 0..={MAX_BOXES}")));
            }
            // Same request ID: repeating the call returns the existing run.
            let options = StartFlowOptions::new()
                .request_id(format!("start-{}", b.collection_id))
                .ignore_already_started(true);
            client
                .start_flow_with_options(
                    &DigitizationFlow::default(),
                    &flow_id(&b.collection_id),
                    DigitizationRequest { collection_id: b.collection_id.clone(), box_count: b.box_count },
                    options,
                )
                .map_err(|e| match e {
                    SdkError::FlowAlreadyStarted { .. } => (409, "collection already digitized".to_string()),
                    e => (502, e.to_string()),
                })?;
            Ok((202, json!({"flow_id": flow_id(&b.collection_id)})))
        })(),
        (Method::Post, ["digitizations", id, "stop"]) => (|| {
            let b: StopBody = if body.trim().is_empty() {
                StopBody { kind: all() }
            } else {
                serde_json::from_str(&body).map_err(|e| (400, e.to_string()))?
            };
            if !["ocr", "color", "all"].contains(&b.kind.as_str()) {
                return Err((400, "kind must be ocr, color or all".into()));
            }
            match client.invoke_rpc(&flow_id(id), STOP_DIGITIZATION, b.kind.clone()) {
                Ok(()) => Ok((202, json!({"stop_requested": b.kind}))),
                Err(SdkError::FlowNotActiveOrNotFound { .. }) | Err(SdkError::FlowClosing { .. }) => {
                    Ok((200, json!({"stop_requested": b.kind, "note": "digitization already ended"})))
                }
                Err(SdkError::FlowNotFound { .. }) => Err((404, "no such digitization".into())),
                Err(e) => Err((502, e.to_string())),
            }
        })(),
        (Method::Get, ["digitizations", id]) => status_of(client, id).map(|v| (200, v)),
        _ => Err((404, "not found".into())),
    };
    let (code, value) = match result {
        Ok(ok) => ok,
        Err((code, msg)) => (code, json!({"error": msg})),
    };
    let response = Response::from_string(value.to_string())
        .with_status_code(code)
        .with_header("Content-Type: application/json".parse::<tiny_http::Header>().unwrap());
    let _ = request.respond(response);
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt().init();
    let server_address = std::env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".into());
    let listen = std::env::var("CONTROLLER_ADDR").unwrap_or_else(|_| "127.0.0.1:8080".into());
    let cache_dir = PathBuf::from(std::env::var("CACHE_DIR").unwrap_or_else(|_| "data/blob-cache".into()));
    std::fs::create_dir_all(&cache_dir)?;

    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(cache_dir, 64 * 1024 * 1024, 10_000)?)?);
    let registry = create_registry()?;
    let worker = Arc::new(Worker::try_new(
        registry.clone(),
        Arc::clone(&cache),
        WorkerOptions::new()
            .server_address(&server_address)
            .pull(PullWorkerOptions::new().max_concurrent_tasks(16)),
    )?);
    let client = Arc::new(Client::try_new(
        registry,
        Arc::clone(&cache),
        ClientOptions::new().server_address(&server_address),
    )?);
    let running = Arc::clone(&worker);
    let worker_thread = thread::spawn(move || running.start());
    tokio::runtime::Builder::new_current_thread().enable_all().build()?.block_on(async {
        tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await
    })??;

    let server = Server::http(&listen).map_err(|e| format!("listen {listen}: {e}"))?;
    println!("controller listening on http://{listen}");
    for request in server.incoming_requests() {
        let client = Arc::clone(&client);
        thread::spawn(move || handle(&client, request));
        if worker_thread.is_finished() {
            break;
        }
    }
    worker.stop();
    worker_thread.join().expect("worker thread")?;
    cache.close()?;
    Ok(())
}
