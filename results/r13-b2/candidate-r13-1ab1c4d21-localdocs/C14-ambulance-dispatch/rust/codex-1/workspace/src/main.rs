mod controller;
mod flow;
mod services;

use std::{env, fs, process::ExitCode, sync::Arc, thread, time::Duration};

use dex_sdk::{
    BlobCache, BlobCacheConfig, Client, ClientOptions, PullWorkerOptions, Registry, Worker,
    WorkerOptions,
};
use sha2::{Digest, Sha256};
use tokio::{runtime, signal, sync::oneshot, time::timeout};

use crate::{
    controller::{Command, USAGE},
    flow::AmbulanceIncident,
    services::Services,
};

type AppResult<T> = Result<T, Box<dyn std::error::Error>>;

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}

fn run() -> AppResult<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    if matches!(args.as_slice(), [arg] if arg == "--help" || arg == "-h") {
        println!("{USAGE}");
        return Ok(());
    }
    let command = Command::parse(&args)?;
    let address = env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".into());
    let services_url = env::var("DEX_TEST_SERVICES_URL")
        .map_err(|_| "Set DEX_TEST_SERVICES_URL to the provided services' base URL")?;
    let runtime = runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()?;
    let flow = AmbulanceIncident::new(Services::new(&services_url, runtime.handle().clone())?);
    let registry = Registry::new().register(flow.clone())?;

    let cache_root = "target/dispatch-cache";
    fs::create_dir_all(cache_root)?;
    let directory = tempfile::Builder::new()
        .prefix("dex-")
        .tempdir_in(cache_root)?;
    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(
        directory.path(),
        64 * 1024 * 1024,
        10_000,
    )?)?);

    let result = match command {
        Command::Worker => run_worker(&runtime, registry, Arc::clone(&cache), &address),
        action => Client::try_new(
            registry,
            Arc::clone(&cache),
            ClientOptions::new().server_address(&address),
        )
        .map_err(Into::into)
        .and_then(|client| action.run(&client, &flow)),
    };
    let close = cache.close();
    result?;
    close?;
    Ok(())
}

fn run_worker(
    runtime: &runtime::Runtime,
    registry: Registry,
    cache: Arc<BlobCache>,
    address: &str,
) -> AppResult<()> {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .init();
    let worker = Arc::new(Worker::try_new(
        registry,
        cache,
        WorkerOptions::new()
            .server_address(address)
            .pull(PullWorkerOptions::new().max_concurrent_tasks(32)),
    )?);
    let mut terminate =
        runtime.block_on(async { signal::unix::signal(signal::unix::SignalKind::terminate()) })?;
    let (exited, mut worker_exited) = oneshot::channel();
    let running_worker = Arc::clone(&worker);
    let worker_thread = thread::spawn(move || {
        let result = running_worker.start();
        let _ = exited.send(());
        result
    });
    let result = runtime.block_on(async {
        tokio::select! {
            registration = timeout(Duration::from_secs(30), worker.wait_pull_registered()) => registration??,
            _ = &mut worker_exited => return Err("Worker exited during registration".into()),
            _ = terminate.recv() => return Ok(()),
            sigint = signal::ctrl_c() => return Ok(sigint?),
        };
        eprintln!("Worker ready (PID {}) at {address}", std::process::id());
        tokio::select! {
            _ = terminate.recv() => Ok(()),
            sigint = signal::ctrl_c() => Ok(sigint?),
            _ = worker_exited => Err("Worker exited unexpectedly".into()),
        }
    });
    worker.stop();
    worker_thread
        .join()
        .map_err(|_| "Worker thread panicked")??;
    result
}

// Length framing keeps different tuples of strings from mapping to the same input.
fn digest(parts: &[&str]) -> String {
    let mut hasher = Sha256::new();
    for part in parts {
        hasher.update((part.len() as u64).to_be_bytes());
        hasher.update(part.as_bytes());
    }
    format!("{:x}", hasher.finalize())
}
