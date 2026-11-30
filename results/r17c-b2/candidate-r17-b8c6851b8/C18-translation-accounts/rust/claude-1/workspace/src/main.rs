//! Controller: starts the Worker and Client, and exposes every user action and read over HTTP.
//!
//!   POST /submissions                 {"customer_id","document_name","target_language"} -> {"submission_number"}
//!   GET  /translations/{number}       status of one translation
//!   POST /translations/{number}/retry
//!   POST /translations/{number}/stop
//!   GET  /accounts                    waiting / translating per account
//!   GET  /accounts/{account}
//!   POST /accounts/{account}/close    close the account's current intake
//!   GET  /health
//! Environment: DEX_SERVER_ADDRESS (default 127.0.0.1:8801), DEX_TEST_SERVICES_URL (vendor base URL),
//! CONTROLLER_ADDR (default 127.0.0.1:8080), CACHE_DIR (default ./.blob-cache).
use serde_json::{json, Value};
use std::sync::Arc;
use translation_service::ops::{self, OpError};
use translation_service::runtime::Runtime;

fn reply(request: tiny_http::Request, code: u16, body: Value) {
    let header = tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"application/json"[..]).expect("header");
    let response = tiny_http::Response::from_string(body.to_string()).with_status_code(code).with_header(header);
    let _ = request.respond(response);
}

fn outcome(result: Result<Value, OpError>) -> (u16, Value) {
    match result {
        Ok(value) => (200, value),
        Err(OpError::NotFound) => (404, json!({"error": "not found"})),
        Err(OpError::Conflict(message)) => (409, json!({"error": message})),
        Err(OpError::Invalid(message)) => (400, json!({"error": message})),
        Err(OpError::Dex(error)) => (502, json!({"error": error.to_string()})),
    }
}

fn route(client: &dex_sdk::Client, method: &str, path: &str, body: &str) -> (u16, Value) {
    let parts: Vec<&str> = path.trim_matches('/').split('/').collect();
    match (method, parts.as_slice()) {
        ("GET", ["health"]) => (200, json!({"ok": true})),
        ("POST", ["submissions"]) => {
            let input: Value = serde_json::from_str(body).unwrap_or(Value::Null);
            let field = |name: &str| input[name].as_str().unwrap_or("").to_string();
            outcome(
                ops::submit(client, &field("customer_id"), &field("document_name"), &field("target_language"))
                    .map(|number| json!({"submission_number": number, "translation_number": number})),
            )
        }
        ("GET", ["translations", number]) => outcome(ops::translation(client, number)),
        ("POST", ["translations", number, "retry"]) => {
            outcome(ops::retry(client, number).map(|_| json!({"translation_number": number, "retried": true})))
        }
        ("POST", ["translations", number, "stop"]) => {
            outcome(ops::stop(client, number).map(|_| json!({"translation_number": number, "stopped": true})))
        }
        ("GET", ["accounts"]) => outcome(ops::accounts(client)),
        ("GET", ["accounts", name]) => outcome(ops::account(client, name)),
        ("POST", ["accounts", name, "close"]) => outcome(ops::close_account(client, name)),
        _ => (404, json!({"error": "unknown route"})),
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt().init();
    let server = std::env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".into());
    let vendor = std::env::var("DEX_TEST_SERVICES_URL").map_err(|_| "DEX_TEST_SERVICES_URL is not set")?;
    let listen = std::env::var("CONTROLLER_ADDR").unwrap_or_else(|_| "127.0.0.1:8080".into());
    let cache_dir = std::env::var("CACHE_DIR").unwrap_or_else(|_| "./.blob-cache".into());

    let mut runtime = Runtime::start(&server, cache_dir.into(), &vendor).await?;
    let client = Arc::clone(&runtime.client);
    let http = Arc::new(tiny_http::Server::http(&listen).map_err(|e| e.to_string())?);
    tracing::info!(%listen, "controller ready");

    let handle = tokio::runtime::Handle::current();
    let serving = tokio::task::spawn_blocking(move || {
        let _guard = handle.enter();
        for mut request in http.incoming_requests() {
            let client = Arc::clone(&client);
            // One thread per request: Client calls block.
            std::thread::spawn(move || {
                let mut body = String::new();
                let _ = request.as_reader().read_to_string(&mut body);
                let method = request.method().to_string();
                let path = request.url().split('?').next().unwrap_or("").to_string();
                let (code, value) = route(&client, &method, &path, &body);
                reply(request, code, value);
            });
        }
    });
    let _ = serving.await;
    runtime.stop();
    Ok(())
}
