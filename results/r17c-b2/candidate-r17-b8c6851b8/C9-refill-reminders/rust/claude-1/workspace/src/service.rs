//! Worker + minimal HTTP controller.
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use dex_sdk::{
    BlobCache, BlobCacheConfig, Client, ClientOptions, PullWorkerOptions, Registry, SdkError,
    SdkResult, StartFlowOptions, Worker, WorkerOptions,
};
use serde_json::{json, Value};
use tiny_http::{Method, Response, Server};

use crate::flow::*;

pub fn create_registry() -> SdkResult<Registry> {
    Registry::new().register(PrescriptionReminderFlow::default())
}

fn flow_id(prescription_id: &str) -> String {
    format!("prescription-{prescription_id}")
}

fn reply(status: u16, body: Value) -> Response<std::io::Cursor<Vec<u8>>> {
    Response::from_string(body.to_string())
        .with_status_code(status)
        .with_header("Content-Type: application/json".parse::<tiny_http::Header>().unwrap())
}

fn end_reason(client: &Client, id: &str) -> Option<String> {
    client.get_attributes(&flow_id(id), (&END_REASON,)).ok().and_then(|t| t.0)
}

fn read_state(client: &Client, id: &str) -> (u16, Value) {
    let fid = flow_id(id);
    let a = client.get_attributes(
        &fid,
        (&STATUS, &END_REASON, &SENT_COUNT, &FAILED_COUNT, &TIME_UNREADABLE),
    );
    let b = client.get_attributes(&fid, (&CHOSEN_TIME_TEXT, &NEXT_REMINDER_AT, &LAST_SENT_AT));
    match (a, b) {
        (Ok((status, reason, sent, failed, unreadable)), Ok((chosen, next, last))) => {
            let ended = reason.is_some();
            (
                200,
                json!({
                    "prescription_id": id,
                    "status": status,
                    "reminders_sent": sent.unwrap_or(0),
                    "reminders_failed": failed.unwrap_or(0),
                    "ended": ended,
                    "ended_by": reason,
                    "chosen_time_text": chosen,
                    "chosen_time_unreadable": unreadable.unwrap_or(false),
                    "next_reminder_at_epoch": if ended { None } else { next },
                    "last_sent_at_epoch": last,
                }),
            )
        }
        (Err(SdkError::FlowNotFound { .. }), _) => (404, json!({"error": "unknown prescription"})),
        (Err(e), _) | (_, Err(e)) => (500, json!({"error": e.to_string()})),
    }
}

fn handle(client: &Client, method: &Method, path: &str, body: &str) -> (u16, Value) {
    let segs: Vec<&str> = path.trim_matches('/').split('/').collect();
    match (method, segs.as_slice()) {
        (Method::Post, ["prescriptions"]) => {
            let input: PrescriptionInput = match serde_json::from_str(body) {
                Ok(v) => v,
                Err(e) => return (400, json!({"error": e.to_string()})),
            };
            if input.prescription_id.is_empty() || input.prescription_id.contains('/') {
                return (400, json!({"error": "bad prescription_id"}));
            }
            let id = input.prescription_id.clone();
            // Stable request ID: a repeated start of the same prescription is not a second run.
            let options = StartFlowOptions::new()
                .request_id(format!("start-{id}"))
                .ignore_already_started(true);
            match client.start_flow_with_options(
                &PrescriptionReminderFlow::default(),
                &flow_id(&id),
                input,
                options,
            ) {
                Ok(run_id) => (200, json!({"prescription_id": id, "run_id": run_id})),
                Err(e) => (500, json!({"error": e.to_string()})),
            }
        }
        (Method::Get, ["prescriptions", id]) => read_state(client, id),
        (Method::Post, ["prescriptions", id, action @ ("refill" | "stop")]) => {
            let rpc = if *action == "refill" { MARK_REFILLED } else { RECORD_STOP_REPLY };
            match client.invoke_rpc_without_input(&flow_id(id), rpc) {
                Ok(reason) => (200, json!({"ended_by": reason})),
                Err(SdkError::FlowNotFound { .. }) => (404, json!({"error": "unknown prescription"})),
                Err(e) => match end_reason(client, id) {
                    // Flow already closed: report what ended it.
                    Some(reason) => (200, json!({"ended_by": reason})),
                    None => (503, json!({"error": e.to_string()})),
                },
            }
        }
        _ => (404, json!({"error": "not found"})),
    }
}

pub fn run() {
    let server_address =
        std::env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".to_string());
    let port = std::env::var("PORT").unwrap_or_else(|_| "8080".to_string());
    let cache_dir = std::env::var("CACHE_DIR").unwrap_or_else(|_| "./.blob-cache".to_string());
    let cache = Arc::new(
        BlobCache::open(
            BlobCacheConfig::new(cache_dir, 64 * 1024 * 1024, 10_000).expect("cache config"),
        )
        .expect("open cache"),
    );
    let registry = create_registry().expect("register flows");
    let worker = Arc::new(
        Worker::try_new(
            registry.clone(),
            Arc::clone(&cache),
            WorkerOptions::new()
                .server_address(&server_address)
                .pull(PullWorkerOptions::new().max_concurrent_tasks(16)),
        )
        .expect("worker"),
    );
    let running = Arc::clone(&worker);
    let worker_thread = thread::spawn(move || running.start());
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    let w = Arc::clone(&worker);
    rt.block_on(async move { tokio::time::timeout(Duration::from_secs(30), w.wait_pull_registered()).await })
        .expect("worker registration timed out")
        .expect("worker registration");
    let client = Arc::new(
        Client::try_new(registry, Arc::clone(&cache), ClientOptions::new().server_address(&server_address))
            .expect("client"),
    );
    let http = Server::http(format!("0.0.0.0:{port}")).expect("bind http");
    tracing::info!("controller listening on port {port}");
    for mut request in http.incoming_requests() {
        let client = Arc::clone(&client);
        thread::spawn(move || {
            let mut body = String::new();
            let _ = request.as_reader().read_to_string(&mut body);
            let path = request.url().split('?').next().unwrap_or("").to_string();
            let (status, value) = handle(&client, request.method(), &path, &body);
            let _ = request.respond(reply(status, value));
        });
    }
    worker.stop();
    let _ = worker_thread.join();
    let _ = cache.close();
}
