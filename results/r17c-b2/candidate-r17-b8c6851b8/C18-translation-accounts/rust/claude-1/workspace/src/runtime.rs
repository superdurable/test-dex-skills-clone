use crate::account::VendorAccountFlow;
use crate::translation::TranslationFlow;
use dex_sdk::*;
use std::path::PathBuf;
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::Duration;

pub fn create_registry(client: Option<Arc<Client>>, vendor_url: &str) -> SdkResult<Registry> {
    Registry::new()
        .register(TranslationFlow::new(client.clone(), vendor_url.to_string()))?
        .register(VendorAccountFlow::new(client))
}

/// The Worker and the Client of this process.
pub struct Runtime {
    pub client: Arc<Client>,
    worker: Arc<Worker>,
    worker_thread: Option<JoinHandle<SdkResult<()>>>,
    cache: Arc<BlobCache>,
}

impl Runtime {
    pub async fn start(server_address: &str, cache_dir: PathBuf, vendor_url: &str) -> Result<Runtime, Box<dyn std::error::Error>> {
        let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(cache_dir, 64 * 1024 * 1024, 10_000)?)?);
        let client_registry = create_registry(None, vendor_url)?;
        let client = Arc::new(Client::try_new(
            client_registry,
            Arc::clone(&cache),
            ClientOptions::new().server_address(server_address),
        )?);
        let worker_registry = create_registry(Some(Arc::clone(&client)), vendor_url)?;
        let worker = Arc::new(Worker::try_new(
            worker_registry,
            Arc::clone(&cache),
            WorkerOptions::new()
                .server_address(server_address)
                .pull(PullWorkerOptions::new().max_concurrent_tasks(256)),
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
        Ok(Runtime { client, worker, worker_thread: Some(worker_thread), cache })
    }

    pub fn stop(&mut self) {
        self.worker.stop();
        if let Some(handle) = self.worker_thread.take() {
            match handle.join() {
                Ok(Err(error)) => tracing::error!(%error, "worker stopped with error"),
                Err(_) => tracing::error!("worker thread panicked"),
                Ok(Ok(())) => {}
            }
        }
        let _ = self.cache.close();
    }
}
