//! Process bootstrap: registry, shared BlobCache, one pull Worker, one Client.

use std::path::PathBuf;
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::Duration;

use dex_sdk::{
    BlobCache, BlobCacheConfig, Client, ClientOptions, PullWorkerOptions, Registry, SdkResult,
    Worker, WorkerOptions,
};

use crate::lot::AuctionLotFlow;

pub fn create_registry() -> SdkResult<Registry> {
    Registry::new().register(AuctionLotFlow::default())
}

pub struct DexRuntime {
    pub client: Arc<Client>,
    worker: Arc<Worker>,
    worker_thread: Option<JoinHandle<SdkResult<()>>>,
    cache: Arc<BlobCache>,
}

impl DexRuntime {
    /// Starts the Worker and Client and waits until the Worker is registered.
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
        let running = Arc::clone(&worker);
        let worker_thread = thread::spawn(move || running.start());

        let waiter = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
        let registered: Result<(), Box<dyn std::error::Error>> = waiter.block_on(async {
            match tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await {
                Ok(result) => result.map_err(Into::into),
                Err(elapsed) => Err(elapsed.into()),
            }
        });
        let mut runtime = Self { client, worker, worker_thread: Some(worker_thread), cache };
        if let Err(error) = registered {
            runtime.stop();
            return Err(error);
        }
        Ok(runtime)
    }

    /// Lets running handlers finish, joins the Worker, and closes the cache.
    pub fn stop(&mut self) {
        self.worker.stop();
        if let Some(thread) = self.worker_thread.take() {
            match thread.join() {
                Ok(Ok(())) => {}
                Ok(Err(error)) => tracing::error!(%error, "pull Worker stopped with an error"),
                Err(_) => tracing::error!("Worker thread panicked"),
            }
        }
        if let Err(error) = self.cache.close() {
            tracing::error!(%error, "closing the cache failed");
        }
    }
}
