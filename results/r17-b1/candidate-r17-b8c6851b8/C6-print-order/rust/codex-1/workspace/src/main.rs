mod controller;
mod order;
mod render;

use std::{
    env, io,
    path::{Path, PathBuf},
    process::ExitCode,
    sync::Arc,
    thread,
    time::Duration,
};

use dex_sdk::{
    BlobCache, BlobCacheConfig, Client, ClientOptions, PullWorkerOptions, Registry, Worker,
    WorkerOptions,
};
use order::{MAX_PHOTOS, PrintOrder};
use render::RenderService;

type AppResult = Result<(), Box<dyn std::error::Error>>;
const USAGE: &str = "Usage: photo-print-shop worker | start ORDER.json | status ORDER_NUMBER";

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}

fn run() -> AppResult {
    let args: Vec<_> = env::args().skip(1).collect();
    let address = env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".into());
    match args.as_slice() {
        [command] if command == "worker" => run_worker(&address),
        [command, input] if command == "start" || command == "status" => {
            let (_cache_directory, cache) = open_cache("controller")?;
            let registry = Registry::new().register(PrintOrder::default())?;
            let client = Client::try_new(
                registry,
                Arc::clone(&cache),
                ClientOptions::new().server_address(&address),
            )?;
            let result = if command == "start" {
                controller::start(&client, Path::new(input))
            } else {
                controller::status(&client, input)
            };
            drop(client);
            let close_result = cache.close();
            result?;
            close_result?;
            Ok(())
        }
        [command] if command == "--help" || command == "-h" => {
            println!("{USAGE}");
            Ok(())
        }
        _ => Err(io::Error::new(io::ErrorKind::InvalidInput, USAGE).into()),
    }
}

fn open_cache(
    component: &str,
) -> Result<(tempfile::TempDir, Arc<BlobCache>), Box<dyn std::error::Error>> {
    let root = env::var_os("PRINT_SHOP_CACHE_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(".local/cache"));
    std::fs::create_dir_all(&root)?;
    let directory = tempfile::Builder::new()
        .prefix(component)
        .tempdir_in(root)?;
    let cache = BlobCache::open(BlobCacheConfig::new(
        directory.path().to_owned(),
        64 * 1024 * 1024,
        10_000,
    )?)?;
    Ok((directory, Arc::new(cache)))
}

fn run_worker(address: &str) -> AppResult {
    tracing_subscriber::fmt().with_writer(io::stderr).init();
    let service = RenderService::from_env()?;
    let registry = Registry::new().register(PrintOrder::with_service(service))?;
    let (_cache_directory, cache) = open_cache("worker")?;
    let slots = env::var("PRINT_SHOP_WORKER_SLOTS")
        .map(|value| value.parse::<usize>())
        .unwrap_or(Ok(MAX_PHOTOS + 1))?;
    if slots == 0 {
        return Err("PRINT_SHOP_WORKER_SLOTS must be positive".into());
    }
    let pull = PullWorkerOptions::new()
        .max_concurrent_tasks(slots)
        .min_open_slots(slots)
        .reserved_rpc_tasks(0);
    let worker = Arc::new(Worker::try_new(
        registry,
        Arc::clone(&cache),
        WorkerOptions::new().server_address(address).pull(pull),
    )?);
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let (exited, mut exit) = tokio::sync::oneshot::channel();
    let running_worker = Arc::clone(&worker);
    let thread = thread::spawn(move || {
        let result = running_worker.start();
        let _ = exited.send(());
        result
    });

    let monitoring: AppResult = runtime.block_on(async {
        tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await??;
        eprintln!("Print order worker registered with Dex at {address}");
        tokio::select! {
            result = shutdown_signal() => result?,
            _ = &mut exit => {}
        }
        Ok(())
    });
    worker.stop();
    let result = thread
        .join()
        .map_err(|_| io::Error::other("worker thread panicked"));
    drop(worker);
    let close_result = cache.close();
    result??;
    monitoring?;
    close_result?;
    Ok(())
}

async fn shutdown_signal() -> io::Result<()> {
    #[cfg(unix)]
    {
        let mut terminate =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
        tokio::select! {
            result = tokio::signal::ctrl_c() => result,
            _ = terminate.recv() => Ok(()),
        }
    }
    #[cfg(not(unix))]
    tokio::signal::ctrl_c().await
}
