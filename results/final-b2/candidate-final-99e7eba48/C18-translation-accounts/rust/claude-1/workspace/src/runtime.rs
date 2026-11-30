//! Process wiring: BlobCache, Client and (optionally) a pull Worker.

use std::path::PathBuf;
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::Duration;

use dex_sdk::{
    BlobCache, BlobCacheConfig, Client, ClientOptions, PullWorkerOptions, SdkResult, Worker,
    WorkerOptions,
};

use crate::deps::ClientHandle;
use crate::registry::create_registry;

pub struct DexRuntime {
    pub client: Arc<Client>,
    worker: Option<Arc<Worker>>,
    worker_thread: Option<JoinHandle<SdkResult<()>>>,
    cache: Arc<BlobCache>,
}

impl DexRuntime {
    /// Connects a Client. With `run_worker`, also runs a Worker that executes the Flows.
    pub async fn start(
        server_address: &str,
        cache_directory: PathBuf,
        run_worker: bool,
    ) -> Result<Self, Box<dyn std::error::Error>> {
        let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(
            cache_directory,
            64 * 1024 * 1024,
            10_000,
        )?)?);
        // The Client needs a Registry first; the Worker's Flows then hold that Client.
        let client = Arc::new(Client::try_new(
            create_registry(ClientHandle::default())?,
            Arc::clone(&cache),
            ClientOptions::new().server_address(server_address),
        )?);
        if !run_worker {
            return Ok(Self { client, worker: None, worker_thread: None, cache });
        }
        let worker = Arc::new(Worker::try_new(
            create_registry(ClientHandle::new(Arc::clone(&client)))?,
            Arc::clone(&cache),
            WorkerOptions::new()
                .server_address(server_address)
                .pull(PullWorkerOptions::new().max_concurrent_tasks(64)),
        )?);
        let running = Arc::clone(&worker);
        let worker_thread = thread::spawn(move || running.start());
        let registered = tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await;
        let registered: Result<(), Box<dyn std::error::Error>> = match registered {
            Ok(result) => result.map_err(Into::into),
            Err(elapsed) => Err(elapsed.into()),
        };
        if let Err(error) = registered {
            worker.stop();
            if let Err(start_error) = worker_thread.join().expect("Worker thread panicked") {
                tracing::error!(error = %start_error, "pull Worker stopped");
            }
            return Err(error);
        }
        Ok(Self { client, worker: Some(worker), worker_thread: Some(worker_thread), cache })
    }

    pub fn stop(mut self) {
        if let Some(worker) = &self.worker {
            worker.stop();
        }
        if let Some(thread) = self.worker_thread.take() {
            match thread.join() {
                Ok(Ok(())) => {}
                Ok(Err(error)) => tracing::error!(error = %error, "Worker stopped with an error"),
                Err(_) => tracing::error!("Worker thread panicked"),
            }
        }
        if let Err(error) = self.cache.close() {
            tracing::error!(error = %error, "closing the blob cache failed");
        }
    }
}
