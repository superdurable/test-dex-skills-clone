//! Worker + Client bootstrap.
use std::path::PathBuf;
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::Duration;

use dex_sdk::*;

use crate::flow::AuctionLotFlow;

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
    /// Starts a Worker and a Client against `server_address` and waits until the Worker is registered.
    pub fn start(server_address: &str, cache_directory: PathBuf) -> Result<Self, Box<dyn std::error::Error>> {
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
                .pull(PullWorkerOptions::new().max_concurrent_tasks(16)),
        )?);
        let client = Arc::new(Client::try_new(
            registry,
            Arc::clone(&cache),
            ClientOptions::new().server_address(server_address),
        )?);
        let running = Arc::clone(&worker);
        let worker_thread = thread::spawn(move || running.start());
        let registration = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?
            .block_on(async {
                tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await
            });
        let registered: Result<(), Box<dyn std::error::Error>> = match registration {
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

    pub fn stop(mut self) -> Result<(), Box<dyn std::error::Error>> {
        self.worker.stop();
        if let Some(thread) = self.worker_thread.take() {
            thread.join().map_err(|_| "Worker thread panicked")??;
        }
        self.cache.close()?;
        Ok(())
    }
}
