//! Blocking-handler HTTP helper that closes the connection when the Step is canceled.
use dex_sdk::{Context, HandlerError, HandlerResult};
use serde_json::Value;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

pub fn base_url() -> String {
    std::env::var("DEX_TEST_SERVICES_URL")
        .expect("DEX_TEST_SERVICES_URL must be set")
        .trim_end_matches('/')
        .to_string()
}

fn runtime() -> &'static tokio::runtime::Runtime {
    static RT: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
    RT.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .expect("http runtime")
    })
}

pub enum Reply {
    /// HTTP status and JSON body.
    Done(u16, Value),
    /// The Step was canceled; the request was dropped, which closes the connection
    /// (ends billing for lookups, withdraws crew requests).
    Canceled,
}

/// Sends one request. While waiting it heartbeats and watches for cancellation; on
/// cancellation the in-flight request is aborted so the connection closes at once.
pub fn call(
    context: &mut Context,
    post: bool,
    path: &str,
    body: Option<Value>,
    timeout: Duration,
) -> HandlerResult<Reply> {
    let url = format!("{}{}", base_url(), path);
    let rt = runtime();
    let handle = rt.spawn(async move {
        let client = reqwest::Client::builder().timeout(timeout).build()?;
        let request = if post { client.post(&url) } else { client.get(&url) };
        let request = match body {
            Some(b) => request.json(&b),
            None => request,
        };
        let response = request.send().await?;
        let status = response.status().as_u16();
        let value: Value = response.json().await.unwrap_or(Value::Null);
        Ok::<_, reqwest::Error>((status, value))
    });
    let mut last_beat = Instant::now();
    loop {
        if context.is_cancelled() {
            handle.abort();
            return Ok(Reply::Canceled);
        }
        if handle.is_finished() {
            break;
        }
        if last_beat.elapsed() > Duration::from_secs(10) {
            context.record_heartbeat()?;
            last_beat = Instant::now();
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    match rt.block_on(handle) {
        Ok(Ok((status, value))) => Ok(Reply::Done(status, value)),
        Ok(Err(e)) => Err(HandlerError::new("HttpError", e.to_string())),
        Err(e) => Err(HandlerError::new("HttpError", e.to_string())),
    }
}
