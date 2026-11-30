//! Worker + Client bootstrap against a Dex Server.
use std::path::PathBuf;
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::Duration;

use dex_sdk::{
    BlobCache, BlobCacheConfig, Client, ClientOptions, PullWorkerOptions, Registry, SdkResult, Worker,
    WorkerOptions,
};

use crate::reminders::flow::PrescriptionReminderFlow;

pub fn create_registry() -> SdkResult<Registry> {
    Registry::new().register(PrescriptionReminderFlow::default())
}

pub struct DexRuntime {
    pub client: Arc<Client>,
    worker: Arc<Worker>,
    worker_thread: Option<JoinHandle<SdkResult<()>>>,
    cache: Arc<BlobCache>,
}

impl DexRuntime {
    /// Starts the Worker on its own thread and returns once it is registered.
    pub fn start(server_address: &str, cache_directory: PathBuf) -> Result<Self, Box<dyn std::error::Error>> {
        let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(cache_directory, 64 * 1024 * 1024, 10_000)?)?);
        let registry = create_registry()?;
        let worker = Arc::new(Worker::try_new(
            registry.clone(),
            Arc::clone(&cache),
            WorkerOptions::new()
                .server_address(server_address)
                .pull(PullWorkerOptions::new().max_concurrent_tasks(16)),
        )?);
        let client = Arc::new(Client::try_new(
            registry,
            Arc::clone(&cache),
            ClientOptions::new().server_address(server_address),
        )?);
        let running_worker = Arc::clone(&worker);
        let worker_thread = thread::spawn(move || running_worker.start());
        let registration = tokio::runtime::Builder::new_current_thread().enable_all().build()?.block_on(async {
            tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await
        });
        let runtime = Self { client, worker, worker_thread: Some(worker_thread), cache };
        match registration {
            Ok(Ok(())) => Ok(runtime),
            Ok(Err(error)) => Err(error.into()),
            Err(elapsed) => Err(elapsed.into()), // Drop stops and joins the Worker
        }
    }
}

impl Drop for DexRuntime {
    fn drop(&mut self) {
        self.worker.stop();
        if let Some(thread) = self.worker_thread.take() {
            match thread.join() {
                Ok(Err(error)) => tracing::error!(%error, "pull Worker stopped"),
                Err(_) => tracing::error!("Worker thread panicked"),
                Ok(Ok(())) => {}
            }
        }
        let _ = self.cache.close();
    }
}
