//! Process wiring: Registry, BlobCache, Client and (optionally) Worker.

use std::path::PathBuf;
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::Duration;

use dex_sdk::{
    BlobCache, BlobCacheConfig, Client, ClientOptions, PullWorkerOptions, Registry, SdkResult,
    Worker, WorkerOptions,
};

use crate::account::AccountFlow;
use crate::job::TranslationJobFlow;
use crate::model::{Deps, install_deps};
use crate::submission::SubmissionFlow;

pub fn create_registry() -> SdkResult<Registry> {
    Registry::new()
        .register(TranslationJobFlow::default())?
        .register(AccountFlow::default())?
        .register(SubmissionFlow::default())
}

pub struct Runtime {
    pub client: Arc<Client>,
    worker: Option<Arc<Worker>>,
    worker_thread: Option<JoinHandle<SdkResult<()>>>,
    cache: Arc<BlobCache>,
}

fn env_or(name: &str, default: &str) -> String {
    std::env::var(name).unwrap_or_else(|_| default.to_string())
}

impl Runtime {
    /// Connects to the Dex Server (`DEX_SERVER_ADDRESS`, default 127.0.0.1:8801) and the
    /// vendor service (`DEX_TEST_SERVICES_URL`). With `with_worker`, also serves the Flows.
    pub fn start(with_worker: bool) -> Result<Runtime, Box<dyn std::error::Error>> {
        let server_address = env_or("DEX_SERVER_ADDRESS", "127.0.0.1:8801");
        let vendor_url = std::env::var("DEX_TEST_SERVICES_URL")
            .map_err(|_| "DEX_TEST_SERVICES_URL is not set")?
            .trim_end_matches('/')
            .to_string();
        let cache_dir = PathBuf::from(env_or(
            "TRANSLATION_CACHE_DIR",
            &format!("{}/translation-service-cache-{}", std::env::temp_dir().display(), std::process::id()),
        ));
        std::fs::create_dir_all(&cache_dir)?;
        let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(cache_dir, 64 * 1024 * 1024, 10_000)?)?);
        let registry = create_registry()?;
        let client = Arc::new(Client::try_new(
            registry.clone(),
            Arc::clone(&cache),
            ClientOptions::new().server_address(&server_address),
        )?);
        install_deps(Deps { client: Arc::clone(&client), vendor_url });
        let mut runtime = Runtime { client, worker: None, worker_thread: None, cache };
        if with_worker {
            let worker = Arc::new(Worker::try_new(
                registry,
                Arc::clone(&runtime.cache),
                WorkerOptions::new()
                    .server_address(&server_address)
                    .pull(PullWorkerOptions::new().max_concurrent_tasks(256)),
            )?);
            let running = Arc::clone(&worker);
            runtime.worker_thread = Some(std::thread::spawn(move || running.start()));
            let tokio_runtime = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
            let registered = tokio_runtime.block_on(async {
                tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await
            });
            runtime.worker = Some(worker);
            match registered {
                Ok(Ok(())) => {}
                Ok(Err(error)) => {
                    runtime.stop();
                    return Err(error.into());
                }
                Err(elapsed) => {
                    runtime.stop();
                    return Err(elapsed.into());
                }
            }
        }
        Ok(runtime)
    }

    pub fn stop(&mut self) {
        if let Some(worker) = self.worker.take() {
            worker.stop();
        }
        if let Some(thread) = self.worker_thread.take() {
            match thread.join() {
                Ok(Err(error)) => tracing::error!(%error, "Worker stopped with an error"),
                Err(_) => tracing::error!("Worker thread panicked"),
                Ok(Ok(())) => {}
            }
        }
        let _ = self.cache.close();
    }

    /// Blocks until the Worker stops.
    pub fn wait_for_worker(&mut self) {
        if let Some(thread) = self.worker_thread.take() {
            let _ = thread.join();
        }
    }
}
