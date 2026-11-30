//! Worker + minimal HTTP controller.
//!   POST /orders              {"order_number","photos":[{photo_id,print_size,paper_type}]}
//!   GET  /orders/{number}     -> {"order_number","state":"rendering|ready|failed","packing_summary":...}
mod orders;
mod registry;

use std::path::PathBuf;
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Json, Router};
use dex_sdk::*;
use orders::flow::*;
use serde_json::{Value, json};

type Shared = Arc<Client>;
type ApiError = (StatusCode, Json<Value>);

fn err(code: StatusCode, msg: impl ToString) -> ApiError {
    (code, Json(json!({ "error": msg.to_string() })))
}

fn flow_id(order_number: &str) -> String {
    format!("order-{order_number}")
}

async fn submit_order(
    State(client): State<Shared>,
    Json(order): Json<OrderRequest>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    if order.order_number.trim().is_empty() || order.order_number.contains('/') {
        return Err(err(StatusCode::BAD_REQUEST, "invalid order_number"));
    }
    if order.photos.is_empty() || order.photos.len() > 200 {
        return Err(err(StatusCode::BAD_REQUEST, "an order needs 1 to 200 photos"));
    }
    if order.photos.iter().any(|p| {
        p.photo_id.is_empty() || p.print_size.is_empty() || p.paper_type.is_empty()
    }) {
        return Err(err(StatusCode::BAD_REQUEST, "photo_id, print_size, paper_type are required"));
    }
    let id = flow_id(&order.order_number);
    let options = StartFlowOptions::new()
        .request_id(format!("submit-{}", order.order_number))
        .ignore_already_started(true)
        .timeout(Duration::from_secs(4 * 3600))
        .initial_attribute(&ORDER_STATUS, STATUS_RENDERING.to_string());
    let number = order.order_number.clone();
    let result = tokio::task::spawn_blocking(move || {
        client.start_flow_with_options(&PrintOrderFlow::default(), &id, order, options)
    })
    .await
    .map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, e))?;
    match result {
        Ok(_) => Ok((StatusCode::ACCEPTED, Json(json!({"order_number": number, "state": STATUS_RENDERING})))),
        Err(SdkError::FlowAlreadyStarted { .. }) => {
            Err(err(StatusCode::CONFLICT, "order number already exists"))
        }
        Err(e) => Err(err(StatusCode::BAD_GATEWAY, e)),
    }
}

async fn order_state(
    State(client): State<Shared>,
    Path(number): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let id = flow_id(&number);
    let result = tokio::task::spawn_blocking(move || {
        client.get_attributes(&id, (&ORDER_STATUS, &PACKING_SUMMARY))
    })
    .await
    .map_err(|e| err(StatusCode::INTERNAL_SERVER_ERROR, e))?;
    match result {
        Ok((status, summary)) => Ok(Json(json!({
            "order_number": number,
            "state": status.unwrap_or_else(|| STATUS_RENDERING.to_string()),
            "packing_summary": summary,
        }))),
        Err(SdkError::FlowNotFound { .. }) => Err(err(StatusCode::NOT_FOUND, "no such order")),
        Err(e) => Err(err(StatusCode::BAD_GATEWAY, e)),
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt().init();
    let server = std::env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".into());
    let cache_dir = PathBuf::from(
        std::env::var("BLOB_CACHE_DIR").unwrap_or_else(|_| "./.blob-cache".into()),
    );
    let listen = std::env::var("CONTROLLER_ADDR").unwrap_or_else(|_| "127.0.0.1:8080".into());

    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(cache_dir, 64 * 1024 * 1024, 10_000)?)?);
    let registry = registry::create_registry()?;
    let worker = Arc::new(Worker::try_new(
        registry.clone(),
        Arc::clone(&cache),
        WorkerOptions::new()
            .server_address(&server)
            .pull(PullWorkerOptions::new().max_concurrent_tasks(250)),
    )?);
    let client = Arc::new(Client::try_new(
        registry,
        Arc::clone(&cache),
        ClientOptions::new().server_address(&server),
    )?);
    let running = Arc::clone(&worker);
    let worker_thread = thread::spawn(move || running.start());
    tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await??;

    let app = Router::new()
        .route("/orders", post(submit_order))
        .route("/orders/{number}", get(order_state))
        .with_state(client);
    let listener = tokio::net::TcpListener::bind(&listen).await?;
    tracing::info!("controller on {listen}");
    axum::serve(listener, app)
        .with_graceful_shutdown(async {
            let _ = tokio::signal::ctrl_c().await;
        })
        .await?;
    worker.stop();
    if let Ok(Err(e)) = worker_thread.join() {
        tracing::error!(error = %e, "worker stopped");
    }
    cache.close()?;
    Ok(())
}
