use crate::flow::IncidentFlow;
use dex_sdk::*;
use std::path::PathBuf;
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::Duration;

pub fn create_registry() -> SdkResult<Registry> {
    Registry::new().register(IncidentFlow::default())
}

pub struct DexRuntime {
    pub client: Arc<Client>,
    worker: Arc<Worker>,
    worker_thread: Option<JoinHandle<SdkResult<()>>>,
    cache: Arc<BlobCache>,
}

impl DexRuntime {
    /// Build Client and Worker; the Worker is started only when `with_worker` is true.
    pub async fn start(
        server_address: &str,
        cache_directory: PathBuf,
        with_worker: bool,
    ) -> Result<DexRuntime, Box<dyn std::error::Error>> {
        let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(cache_directory, 64 * 1024 * 1024, 10_000)?)?);
        let registry = create_registry()?;
        let worker = Arc::new(Worker::try_new(
            registry.clone(),
            Arc::clone(&cache),
            WorkerOptions::new()
                .server_address(server_address)
                .pull(PullWorkerOptions::new().max_concurrent_tasks(32)),
        )?);
        let client = Arc::new(Client::try_new(
            registry,
            Arc::clone(&cache),
            ClientOptions::new().server_address(server_address),
        )?);
        let mut rt = DexRuntime { client, worker: Arc::clone(&worker), worker_thread: None, cache };
        if with_worker {
            let w = Arc::clone(&worker);
            rt.worker_thread = Some(thread::spawn(move || w.start()));
            let registered = tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await;
            let result: Result<(), Box<dyn std::error::Error>> = match registered {
                Ok(r) => r.map_err(Into::into),
                Err(e) => Err(e.into()),
            };
            if let Err(e) = result {
                rt.stop();
                return Err(e);
            }
        }
        Ok(rt)
    }

    pub fn stop(&mut self) {
        if let Some(t) = self.worker_thread.take() {
            self.worker.stop();
            if let Ok(Err(e)) = t.join() {
                tracing::error!(error = %e, "worker stopped with error");
            }
        }
        let _ = self.cache.close();
    }
}
