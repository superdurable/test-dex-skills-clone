//! Blocking-looking HTTP calls from a Step handler that stay cancellable.
//!
//! The request runs on a shared Tokio runtime. The handler polls the Dex
//! cancellation flag every 100 ms; on cancellation the request task is aborted,
//! which drops the future and closes the connection (ending billing / withdrawing
//! a crew request at the provider).
use dex_sdk::{Context, HandlerError, HandlerResult};
use serde_json::Value;
use std::sync::mpsc::{channel, RecvTimeoutError};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

static RUNTIME: OnceLock<tokio::runtime::Runtime> = OnceLock::new();

fn runtime() -> &'static tokio::runtime::Runtime {
    RUNTIME.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .expect("tokio runtime")
    })
}

pub fn base_url() -> String {
    std::env::var("DEX_TEST_SERVICES_URL")
        .expect("DEX_TEST_SERVICES_URL must be set")
        .trim_end_matches('/')
        .to_string()
}

pub enum Outcome {
    /// HTTP status and JSON body.
    Response(u16, Value),
    /// The Step was canceled by Dex; the request has been closed.
    Cancelled,
}

pub fn call(
    context: &mut Context,
    method: &str,
    path: &str,
    body: Option<Value>,
    timeout: Duration,
) -> HandlerResult<Outcome> {
    let url = format!("{}{}", base_url(), path);
    let is_post = method == "POST";
    let (tx, rx) = channel();
    let handle = runtime().spawn(async move {
        let client = match reqwest::Client::builder().timeout(timeout).build() {
            Ok(c) => c,
            Err(e) => {
                let _ = tx.send(Err(e.to_string()));
                return;
            }
        };
        let request = if is_post {
            let r = client.post(&url);
            match body {
                Some(b) => r.json(&b),
                None => r,
            }
        } else {
            client.get(&url)
        };
        let result = async {
            let response = request.send().await.map_err(|e| e.to_string())?;
            let status = response.status().as_u16();
            let text = response.text().await.map_err(|e| e.to_string())?;
            let json = serde_json::from_str(&text).unwrap_or(Value::String(text));
            Ok::<_, String>((status, json))
        }
        .await;
        let _ = tx.send(result);
    });
    let mut last_heartbeat = Instant::now();
    loop {
        match rx.recv_timeout(Duration::from_millis(100)) {
            Ok(Ok((status, json))) => return Ok(Outcome::Response(status, json)),
            Ok(Err(message)) => return Err(HandlerError::new("HttpError", message)),
            Err(RecvTimeoutError::Timeout) => {
                if context.is_cancelled() {
                    handle.abort();
                    return Ok(Outcome::Cancelled);
                }
                if last_heartbeat.elapsed() >= Duration::from_secs(10) {
                    context.record_heartbeat()?;
                    last_heartbeat = Instant::now();
                }
            }
            Err(RecvTimeoutError::Disconnected) => {
                return Err(HandlerError::new("HttpError", "request task ended"))
            }
        }
    }
}
