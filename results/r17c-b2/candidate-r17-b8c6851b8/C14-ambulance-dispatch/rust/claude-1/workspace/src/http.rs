//! Cancellable blocking HTTP calls. Dropping the in-flight request future closes the
//! connection, which ends the lookup (and its billing) or withdraws the crew request.
use dex_sdk::{Context, HandlerError};
use serde_json::Value;
use std::sync::OnceLock;
use std::time::Duration;

pub enum Outcome {
    Cancelled,
    Response(u16, Value),
}

static RUNTIME: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();

fn runtime() -> &'static tokio::runtime::Runtime {
    RUNTIME.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .expect("http runtime")
    })
}

pub fn base_url() -> String {
    std::env::var("DEX_TEST_SERVICES_URL")
        .expect("DEX_TEST_SERVICES_URL must be set")
        .trim_end_matches('/')
        .to_string()
}

pub fn call(
    context: &Context,
    post_body: Option<Value>,
    url: String,
    timeout: Duration,
) -> Result<Outcome, HandlerError> {
    let client = CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .pool_max_idle_per_host(0)
            .build()
            .expect("http client")
    });
    runtime().block_on(async {
        let builder = match &post_body {
            Some(body) => client.post(&url).json(body),
            None => client.get(&url),
        };
        let request = builder.timeout(timeout).send();
        tokio::pin!(request);
        loop {
            tokio::select! {
                result = &mut request => {
                    let response = result.map_err(|e| HandlerError::new("HttpError", e.to_string()))?;
                    let status = response.status().as_u16();
                    let text = response.text().await
                        .map_err(|e| HandlerError::new("HttpError", e.to_string()))?;
                    let value = serde_json::from_str(&text).unwrap_or(Value::Null);
                    return Ok(Outcome::Response(status, value));
                }
                _ = tokio::time::sleep(Duration::from_millis(100)) => {
                    if context.is_cancelled() {
                        return Ok(Outcome::Cancelled);
                    }
                }
            }
        }
    })
}
