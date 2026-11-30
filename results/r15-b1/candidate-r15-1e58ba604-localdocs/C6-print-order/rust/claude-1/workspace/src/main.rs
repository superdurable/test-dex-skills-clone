//! Worker + minimal controller (HTTP) for photo print orders.
//!
//!   POST /orders                 start an order  {"order_number","photos":[{photo_id,print_size,paper_type}]}
//!   GET  /orders/{order_number}  read status ("rendering"|"ready"|"failed") and packing summary
use axum::{extract::{Path, State}, http::StatusCode, routing::{get, post}, Json, Router};
use dex_sdk::{BlobCache, BlobCacheConfig, Client, ClientOptions, PullWorkerOptions, SdkError, StartFlowOptions, Worker, WorkerOptions};
use photo_print_shop::order::*;
use std::{sync::Arc, thread, time::Duration};

type Shared = Arc<Client>;

fn registry(render_url: &str) -> dex_sdk::SdkResult<dex_sdk::Registry> {
    dex_sdk::Registry::new().register(OrderFlow::new(render_url))
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> T {
    tokio::task::spawn_blocking(f).await.expect("blocking task")
}

async fn start_order(State(client): State<Shared>, Json(order): Json<OrderRequest>) -> (StatusCode, Json<serde_json::Value>) {
    if let Err(reason) = validate(&order) {
        return (StatusCode::BAD_REQUEST, Json(serde_json::json!({"error": reason})));
    }
    let id = order.order_number.clone();
    // Request ID = order number: a repeated submission of the same order is not rendered twice.
    let result = blocking(move || {
        client.start_flow_with_options(
            &OrderFlow::default(),
            &id.clone(),
            order,
            StartFlowOptions::new()
                .request_id(&id)
                .ignore_already_started(true)
                .initial_attribute(&ORDER_STATUS, "rendering".to_string()),
        )
    })
    .await;
    match result {
        Ok(run_id) => (StatusCode::ACCEPTED, Json(serde_json::json!({"run_id": run_id, "status": "rendering"}))),
        Err(SdkError::FlowAlreadyStarted { .. }) => (StatusCode::CONFLICT, Json(serde_json::json!({"error": "order number already used"}))),
        Err(e) => (StatusCode::BAD_GATEWAY, Json(serde_json::json!({"error": e.to_string()}))),
    }
}

async fn get_order(State(client): State<Shared>, Path(number): Path<String>) -> (StatusCode, Json<serde_json::Value>) {
    let result = blocking(move || client.get_attributes(&number, (&ORDER_STATUS, &PACKING_SUMMARY))).await;
    match result {
        Ok((status, summary)) => (
            StatusCode::OK,
            Json(serde_json::json!({"status": status.unwrap_or_else(|| "rendering".into()), "packing_summary": summary})),
        ),
        Err(SdkError::FlowNotFound { .. }) => (StatusCode::NOT_FOUND, Json(serde_json::json!({"error": "unknown order"}))),
        Err(e) => (StatusCode::BAD_GATEWAY, Json(serde_json::json!({"error": e.to_string()}))),
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt().init();
    let server = std::env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".into());
    let render_url = std::env::var("DEX_TEST_SERVICES_URL")?;
    let port = std::env::var("CONTROLLER_PORT").unwrap_or_else(|_| "8080".into());
    let cache_dir = std::env::var("CACHE_DIR").unwrap_or_else(|_| "./.cache".into());

    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(cache_dir, 64 * 1024 * 1024, 10_000)?)?);
    let worker = Arc::new(Worker::try_new(
        registry(&render_url)?,
        Arc::clone(&cache),
        // 200 photos render at once, so the Worker needs at least that many slots (+ RPC headroom).
        WorkerOptions::new().server_address(&server).pull(PullWorkerOptions::new().max_concurrent_tasks(256)),
    )?);
    let client = Arc::new(Client::try_new(registry(&render_url)?, Arc::clone(&cache), ClientOptions::new().server_address(&server))?);
    let running = Arc::clone(&worker);
    let worker_thread = thread::spawn(move || running.start());
    tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await??;

    let app = Router::new()
        .route("/orders", post(start_order))
        .route("/orders/{order_number}", get(get_order))
        .with_state(client);
    let listener = tokio::net::TcpListener::bind(format!("127.0.0.1:{port}")).await?;
    println!("controller listening on 127.0.0.1:{port}");
    axum::serve(listener, app).with_graceful_shutdown(async { let _ = tokio::signal::ctrl_c().await; }).await?;
    worker.stop();
    if let Ok(Err(e)) = worker_thread.join() { eprintln!("worker stopped: {e}"); }
    cache.close()?;
    Ok(())
}
