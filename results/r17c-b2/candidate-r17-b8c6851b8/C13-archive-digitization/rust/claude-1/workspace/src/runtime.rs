use std::path::PathBuf;
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::Duration;

use dex_sdk::*;

use crate::digitization::*;

pub fn create_registry() -> SdkResult<Registry> {
    Registry::new().register(DigitizationFlow::default())
}

pub struct Runtime {
    pub client: Arc<Client>,
    worker: Option<Arc<Worker>>,
    worker_thread: Option<JoinHandle<SdkResult<()>>>,
    cache: Arc<BlobCache>,
}

impl Runtime {
    /// `with_worker` also runs the Worker that executes the Flow's Steps and RPCs.
    pub fn start(server: &str, cache_dir: PathBuf, with_worker: bool) -> Result<Self, Box<dyn std::error::Error>> {
        std::fs::create_dir_all(&cache_dir)?;
        let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(cache_dir, 64 * 1024 * 1024, 10_000)?)?);
        let registry = create_registry()?;
        let client = Arc::new(Client::try_new(
            registry.clone(),
            Arc::clone(&cache),
            ClientOptions::new().server_address(server),
        )?);
        let (mut worker_out, mut thread_out) = (None, None);
        if with_worker {
            let worker = Arc::new(Worker::try_new(
                registry,
                Arc::clone(&cache),
                WorkerOptions::new()
                    .server_address(server)
                    .pull(PullWorkerOptions::new().max_concurrent_tasks(16)),
            )?);
            let running = Arc::clone(&worker);
            thread_out = Some(thread::spawn(move || running.start()));
            let rt = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
            rt.block_on(async {
                tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await
            })??;
            worker_out = Some(worker);
        }
        Ok(Self { client, worker: worker_out, worker_thread: thread_out, cache })
    }

    pub fn shutdown(mut self) {
        if let Some(worker) = &self.worker {
            worker.stop();
        }
        if let Some(handle) = self.worker_thread.take() {
            match handle.join() {
                Ok(Err(error)) => tracing::error!(%error, "worker stopped with error"),
                Err(_) => tracing::error!("worker thread panicked"),
                _ => {}
            }
        }
        let _ = self.cache.close();
    }
}

// ---- controller operations ----

/// Starts the digitization of a collection. Retrying the same start is harmless.
pub fn start_digitization(client: &Client, collection_id: &str, box_count: u32) -> SdkResult<String> {
    let options = StartFlowOptions::new()
        .request_id(format!("start-{collection_id}"))
        .ignore_already_started(true);
    client.start_flow_with_options(
        &DigitizationFlow::default(),
        &flow_id_for(collection_id),
        DigitizationRequest { collection_id: collection_id.to_string(), box_count },
        options,
    )
}

/// Stops the digitization: each kind finishes its current box and starts no other.
/// Returns false when the digitization already ended.
pub fn stop_digitization(client: &Client, collection_id: &str) -> SdkResult<bool> {
    match client.invoke_rpc_without_input(&flow_id_for(collection_id), STOP_DIGITIZATION) {
        Ok(()) => Ok(true),
        Err(SdkError::FlowNotActiveOrNotFound { .. } | SdkError::FlowClosing { .. }) => Ok(false),
        Err(error) => Err(error),
    }
}

/// Reads committed state without needing a Worker.
pub fn read_status(client: &Client, collection_id: &str) -> SdkResult<DigitizationStatus> {
    let flow_id = flow_id_for(collection_id);
    let (count, stop, od, os, cd, cs) =
        client.get_attributes(&flow_id, (&BOX_COUNT, &STOP_REQUESTED, &OCR_DONE, &OCR_STATUS, &CC_DONE, &CC_STATUS))?;
    let kind = |done: Option<u32>, status: Option<String>| {
        let status = status.unwrap_or_else(|| "pending".to_string());
        KindProgress {
            boxes_done: done.unwrap_or(0),
            stopped_early: status == "stopped" || status == "failed",
            status,
        }
    };
    Ok(DigitizationStatus {
        box_count: count.unwrap_or(0),
        stop_requested: stop.unwrap_or(false),
        ocr: kind(od, os),
        color_correction: kind(cd, cs),
    })
}
