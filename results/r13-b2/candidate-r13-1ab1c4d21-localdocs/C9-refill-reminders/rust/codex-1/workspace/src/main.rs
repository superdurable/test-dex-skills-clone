mod controller;
mod flow;
mod sms;

use std::{env, io, path::PathBuf, sync::Arc, thread, time::Duration};

use dex_sdk::{BlobCache, BlobCacheConfig, PullWorkerOptions, Registry, Worker, WorkerOptions};
use tokio::signal::unix::{SignalKind, signal};

use crate::{controller::Command, flow::PrescriptionReminders, sms::SmsGateway};

type AppResult<T> = Result<T, Box<dyn std::error::Error>>;

fn main() -> AppResult<()> {
    tracing_subscriber::fmt()
        .with_writer(io::stderr)
        .with_max_level(tracing::Level::WARN)
        .init();

    let command = Command::parse(env::args().skip(1))?;
    let server = env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".into());
    let cache_root = env::var_os("REFILL_CACHE_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(".local/cache"));
    let (role, gateway) = if matches!(command, Command::Worker) {
        let base = env::var("DEX_TEST_SERVICES_URL")?;
        ("worker", Some(SmsGateway::new(&base)?))
    } else {
        ("controller", None)
    };

    // Separate process caches let controllers and workers run concurrently.
    let cache_dir = cache_root.join(format!("{role}-{}", std::process::id()));
    std::fs::create_dir_all(&cache_dir)?;
    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(
        &cache_dir,
        64 * 1024 * 1024,
        10_000,
    )?)?);
    let result = (|| {
        let registry = Registry::new().register(PrescriptionReminders::new(gateway))?;
        match command {
            Command::Worker => run_worker(registry, Arc::clone(&cache), &server),
            command => controller::run(command, registry, Arc::clone(&cache), &server),
        }
    })();
    let close = cache.close();
    drop(cache);
    let cleanup = std::fs::remove_dir_all(cache_dir);
    result?;
    close?;
    cleanup?;
    Ok(())
}

fn run_worker(registry: Registry, cache: Arc<BlobCache>, server: &str) -> AppResult<()> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let mut terminate = {
        let _guard = runtime.enter();
        signal(SignalKind::terminate())?
    };
    let worker = Arc::new(Worker::try_new(
        registry,
        cache,
        WorkerOptions::new().server_address(server).pull(
            PullWorkerOptions::new()
                .max_concurrent_tasks(16)
                .reserved_rpc_tasks(2),
        ),
    )?);
    let active_worker = Arc::clone(&worker);
    let (finished, mut worker_done) = tokio::sync::oneshot::channel();
    let worker_thread = thread::spawn(move || {
        let result = active_worker.start();
        let _ = finished.send(());
        result
    });

    let lifecycle: AppResult<()> = runtime.block_on(async {
        tokio::select! {
            result = tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()) => {
                result??;
            }
            _ = &mut worker_done => return Err("Dex worker exited during registration".into()),
            _ = terminate.recv() => return Ok(()),
            result = tokio::signal::ctrl_c() => return Ok(result?),
        }
        eprintln!("Refill worker registered with Dex at {server}");
        tokio::select! {
            _ = &mut worker_done => Err("Dex worker exited unexpectedly".into()),
            _ = terminate.recv() => Ok(()),
            result = tokio::signal::ctrl_c() => Ok(result?),
        }
    });
    worker.stop();
    worker_thread.join().map_err(|_| "Dex worker panicked")??;
    lifecycle
}
