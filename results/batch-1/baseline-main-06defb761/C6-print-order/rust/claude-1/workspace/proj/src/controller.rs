//! Minimal controller: runs the Worker, starts orders, and reads their state.

use std::path::PathBuf;
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::Duration;

use dex_sdk::{
    BlobCache, BlobCacheConfig, Client, ClientOptions, PullWorkerOptions, SdkResult,
    StartFlowOptions, Worker, WorkerOptions,
};

use crate::create_registry;
use crate::flow::{PrintOrderFlow, ORDER_STATUS, PACKING_SUMMARY};
use crate::model::*;

pub struct Controller {
    pub client: Arc<Client>,
    worker: Arc<Worker>,
    worker_thread: Option<JoinHandle<SdkResult<()>>>,
    cache: Arc<BlobCache>,
}

impl Controller {
    pub async fn start(
        server_address: &str,
        cache_directory: PathBuf,
    ) -> Result<Self, Box<dyn std::error::Error>> {
        let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(
            cache_directory,
            64 * 1024 * 1024,
            10_000,
        )?)?);
        let registry = create_registry()?;
        let worker = Arc::new(Worker::try_new(
            registry.clone(),
            Arc::clone(&cache),
            WorkerOptions::new()
                .server_address(server_address)
                // Every photo of an order renders at once; allow a full order in parallel.
                .pull(PullWorkerOptions::new().max_concurrent_tasks(256)),
        )?);
        let client = Arc::new(Client::try_new(
            registry,
            Arc::clone(&cache),
            ClientOptions::new().server_address(server_address),
        )?);
        let running = Arc::clone(&worker);
        let worker_thread = thread::spawn(move || running.start());
        match tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await {
            Ok(Ok(())) => {}
            other => {
                worker.stop();
                let _ = worker_thread.join();
                return Err(match other {
                    Ok(Err(e)) => e.into(),
                    Err(e) => e.into(),
                    Ok(Ok(())) => unreachable!(),
                });
            }
        }
        Ok(Self { client, worker, worker_thread: Some(worker_thread), cache })
    }

    /// Starts an order. Retrying the same order is safe: the request ID is the order ID and an
    /// already-started order is not an error.
    pub fn submit_order(&self, order: PrintOrder) -> SdkResult<String> {
        let flow_id = order.order_id.clone();
        self.client.start_flow_with_options(
            &PrintOrderFlow::default(),
            &flow_id,
            order,
            StartFlowOptions::new()
                .request_id(format!("start-{flow_id}"))
                .ignore_already_started(true)
                // Staff see "rendering" from the moment the start is accepted.
                .initial_attribute(&ORDER_STATUS, STATUS_RENDERING.to_string()),
        )
    }

    /// Staff read: rendering / ready / ..., plus the packing summary once ready.
    pub fn read_order(&self, order_id: &str) -> SdkResult<Option<OrderView>> {
        let (status, summary) =
            self.client.get_attributes(order_id, (&ORDER_STATUS, &PACKING_SUMMARY))?;
        Ok(status.map(|status| OrderView { status, packing_summary: summary }))
    }

    /// Blocks until the order's Flow closes (ready or failed) or the timeout passes, then returns
    /// the order as staff would read it. A closed Flow stays readable.
    pub fn wait_until_settled(&self, order_id: &str, timeout: Duration) -> SdkResult<Option<OrderView>> {
        self.client.wait_for_flow_with_timeout(order_id, timeout)?;
        self.read_order(order_id)
    }

    pub fn shutdown(mut self) {
        self.worker.stop();
        if let Some(handle) = self.worker_thread.take() {
            if let Ok(Err(e)) = handle.join() {
                tracing::error!(error = %e, "pull Worker stopped");
            }
        }
        if let Err(e) = self.cache.close() {
            tracing::error!(error = %e, "closing blob cache");
        }
    }
}
