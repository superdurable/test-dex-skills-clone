//! Registry, Worker, and Client bootstrap.

use std::path::PathBuf;
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::Duration;

use dex_sdk::{
    BlobCache, BlobCacheConfig, Client, ClientOptions, PullWorkerOptions, Registry, SdkResult,
    Worker, WorkerOptions,
};

use crate::lot::AuctionLotFlow;

/// Every Flow this process starts or runs.
pub fn create_registry() -> SdkResult<Registry> {
    Registry::new().register(AuctionLotFlow::default())
}

/// A running Worker with its Client.
pub struct DexRuntime {
    /// Shared Client.
    pub client: Arc<Client>,
    worker: Arc<Worker>,
    worker_thread: Option<JoinHandle<SdkResult<()>>>,
    cache: Arc<BlobCache>,
}

impl DexRuntime {
    /// Starts the Worker and Client and waits until the Worker is registered.
    pub async fn start(server_address: &str, cache_directory: PathBuf) -> Result<Self, Box<dyn std::error::Error>> {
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
        let running = Arc::clone(&worker);
        let worker_thread = thread::spawn(move || running.start());
        let registered: Result<(), Box<dyn std::error::Error>> =
            match tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await {
                Ok(result) => result.map_err(Into::into),
                Err(elapsed) => Err(elapsed.into()),
            };
        if let Err(error) = registered {
            worker.stop();
            let _ = worker_thread.join();
            return Err(error);
        }
        Ok(Self { client, worker, worker_thread: Some(worker_thread), cache })
    }

    /// Stops the Worker, waits for it, and closes the cache.
    pub fn shutdown(mut self) -> SdkResult<()> {
        self.worker.stop();
        let result = self.worker_thread.take().map(|t| t.join().expect("Worker thread panicked")).unwrap_or(Ok(()));
        if let Err(error) = self.cache.close() {
            tracing::warn!(%error, "closing the blob cache failed");
        }
        result
    }
}
