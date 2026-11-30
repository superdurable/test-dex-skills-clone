use std::path::PathBuf;
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::Duration;

use dex_sdk::{
    BlobCache, BlobCacheConfig, Client, ClientOptions, PullWorkerOptions, SdkResult, Worker,
    WorkerOptions,
};

use crate::deps::Deps;
use crate::registry::create_registry;
use crate::vendor::Vendor;

pub struct DexRuntime {
    pub client: Arc<Client>,
    worker: Arc<Worker>,
    worker_thread: Option<JoinHandle<SdkResult<()>>>,
    cache: Arc<BlobCache>,
}

impl DexRuntime {
    /// Starts the Worker and the Client. Returns once the Worker is registered.
    pub async fn start(
        server_address: &str,
        cache_directory: PathBuf,
        vendor: Arc<dyn Vendor>,
    ) -> Result<Self, Box<dyn std::error::Error>> {
        let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(
            cache_directory,
            64 * 1024 * 1024,
            10_000,
        )?)?);
        // The Client needs a Registry; Flows that call the Client need the Client.
        let client = Arc::new(Client::try_new(
            create_registry(Deps::detached(Arc::clone(&vendor)))?,
            Arc::clone(&cache),
            ClientOptions::new().server_address(server_address),
        )?);
        let registry = create_registry(Deps::attached(Arc::clone(&client), vendor))?;
        let worker = Arc::new(Worker::try_new(
            registry,
            Arc::clone(&cache),
            WorkerOptions::new()
                .server_address(server_address)
                .pull(PullWorkerOptions::new().max_concurrent_tasks(64)),
        )?);
        let running = Arc::clone(&worker);
        let worker_thread = thread::spawn(move || running.start());
        let registered: Result<(), Box<dyn std::error::Error>> =
            match tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await
            {
                Ok(result) => result.map_err(Into::into),
                Err(elapsed) => Err(elapsed.into()),
            };
        if let Err(error) = registered {
            // Dropping Client, Worker and cache joins internal runtimes: do it off the executor.
            let _ = tokio::task::spawn_blocking(move || {
                worker.stop();
                if let Err(start_error) = worker_thread.join().expect("Worker thread panicked") {
                    tracing::error!(error = %start_error, "pull Worker stopped");
                }
                drop(client);
                drop(worker);
                drop(cache);
            })
            .await;
            return Err(error);
        }
        Ok(Self { client, worker, worker_thread: Some(worker_thread), cache })
    }

    pub fn shutdown(mut self) {
        self.worker.stop();
        if let Some(handle) = self.worker_thread.take() {
            if let Err(error) = handle.join().expect("Worker thread panicked") {
                tracing::error!(error = %error, "pull Worker stopped with error");
            }
        }
        if let Err(error) = self.cache.close() {
            tracing::error!(error = %error, "closing blob cache failed");
        }
    }
}
