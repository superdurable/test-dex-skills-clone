//! Worker and Client bootstrap for the auction application.

use std::path::PathBuf;
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::Duration;

use dex_blob_cache::{BlobCache, BlobCacheConfig};
use dex_sdk::{
    Client, ClientOptions, PullWorkerOptions, Registry, SdkResult, Worker, WorkerOptions,
};

use crate::lot_flow::LotFlow;

pub fn create_registry() -> SdkResult<Registry> {
    Registry::new().register(LotFlow::default())
}

pub struct DexRuntime {
    pub client: Arc<Client>,
    worker: Arc<Worker>,
    worker_thread: Option<JoinHandle<SdkResult<()>>>,
    cache: Arc<BlobCache>,
}

impl DexRuntime {
    pub async fn start(
        server_address: &str,
        cache_directory: PathBuf,
    ) -> Result<DexRuntime, Box<dyn std::error::Error>> {
        // Client and Worker own internal runtimes, so build them off the async executor.
        let address = server_address.to_string();
        let (cache, worker, client) = tokio::task::spawn_blocking(
            move || -> Result<_, Box<dyn std::error::Error + Send + Sync>> {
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
                    .server_address(&address)
                    .pull(PullWorkerOptions::new().max_concurrent_tasks(16)),
            )?);
            let client = Arc::new(Client::try_new(
                registry,
                Arc::clone(&cache),
                ClientOptions::new().server_address(&address),
            )?);
                Ok((cache, worker, client))
            },
        )
        .await?
        .map_err(|e| -> Box<dyn std::error::Error> { e.to_string().into() })?;
        let running = Arc::clone(&worker);
        let worker_thread = thread::spawn(move || running.start());
        let registered: Result<(), Box<dyn std::error::Error>> =
            match tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await
            {
                Ok(result) => result.map_err(Into::into),
                Err(elapsed) => Err(elapsed.into()),
            };
        if let Err(error) = registered {
            worker.stop();
            // Dropping the Client outside async context.
            let _ = tokio::task::spawn_blocking(move || drop(client)).await;
            if let Err(start_error) = worker_thread.join().expect("Worker thread panicked") {
                tracing::error!(error = %start_error, "pull Worker stopped");
            }
            return Err(error);
        }
        Ok(DexRuntime { client, worker, worker_thread: Some(worker_thread), cache })
    }

    pub fn shutdown(mut self) {
        self.worker.stop();
        if let Some(thread) = self.worker_thread.take() {
            if let Err(error) = thread.join().expect("Worker thread panicked") {
                tracing::error!(error = %error, "pull Worker stopped with error");
            }
        }
        let _ = self.cache.close();
    }
}
