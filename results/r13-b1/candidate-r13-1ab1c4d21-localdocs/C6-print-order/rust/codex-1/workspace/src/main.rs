mod controller;
mod print_order;

use std::{
    env,
    error::Error,
    fs::{self, File},
    io,
    path::PathBuf,
    sync::Arc,
    thread,
    time::Duration,
};

use dex_sdk::{
    BlobCache, BlobCacheConfig, Client, ClientOptions, PullWorkerOptions, Registry, Worker,
    WorkerOptions,
};

use print_order::{MAX_PHOTOS, PrintOrder};

const USAGE: &str = "Usage: photo-print-shop worker | start <order.json|-> | status <order-number>";

fn main() {
    if let Err(error) = run() {
        eprintln!("{error}");
        std::process::exit(1);
    }
}

fn run() -> Result<(), Box<dyn Error>> {
    let args: Vec<String> = env::args().skip(1).collect();
    match args.as_slice() {
        [command] if matches!(command.as_str(), "-h" | "--help") => {
            println!("{USAGE}");
            return Ok(());
        }
        [command] if command == "worker" => {}
        [command, _] if matches!(command.as_str(), "start" | "status") => {}
        _ => return Err(USAGE.into()),
    }

    let server_address = env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".into());
    let is_worker = args[0] == "worker";
    if is_worker {
        print_order::configure_render_service()?;
    }
    let registry = Registry::new().register(PrintOrder)?;
    let cache_root = env::var_os("DEX_CACHE_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(".local/cache"));
    fs::create_dir_all(&cache_root)?;
    let controller_cache = if is_worker {
        None
    } else {
        Some(
            tempfile::Builder::new()
                .prefix("controller-")
                .tempdir_in(&cache_root)?,
        )
    };
    let cache_dir = controller_cache
        .as_ref()
        .map_or_else(|| cache_root.join("worker"), |dir| dir.path().to_owned());
    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(
        cache_dir,
        64 * 1024 * 1024,
        10_000,
    )?)?);

    let result = match args.as_slice() {
        [command] if command == "worker" => run_worker(registry, cache.clone(), &server_address),
        [command, value] => {
            let client = Client::try_new(
                registry,
                cache.clone(),
                ClientOptions::new().server_address(server_address),
            )?;
            if command == "start" {
                let order = if value == "-" {
                    serde_json::from_reader(io::stdin().lock())?
                } else {
                    serde_json::from_reader(File::open(value)?)?
                };
                println!(
                    "{}",
                    serde_json::to_string_pretty(&controller::submit(&client, order)?)?
                );
            } else {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&controller::status(&client, value)?)?
                );
            }
            Ok(())
        }
        _ => unreachable!("validated arguments"),
    };
    let close = cache.close();
    result?;
    close?;
    Ok(())
}

fn run_worker(
    registry: Registry,
    cache: Arc<BlobCache>,
    server_address: &str,
) -> Result<(), Box<dyn Error>> {
    tracing_subscriber::fmt().with_writer(io::stderr).init();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let worker = Arc::new(Worker::try_new(
        registry,
        cache,
        WorkerOptions::new().server_address(server_address).pull(
            PullWorkerOptions::new()
                .max_concurrent_tasks(MAX_PHOTOS + 2)
                .min_open_slots(MAX_PHOTOS + 2),
        ),
    )?);
    let (stopped, mut worker_stopped) = tokio::sync::oneshot::channel();
    let running_worker = worker.clone();
    let thread = thread::spawn(move || {
        let result = running_worker.start();
        let _ = stopped.send(());
        result
    });

    let result: Result<(), Box<dyn Error>> = runtime.block_on(async {
        tokio::select! {
            registered = tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()) => {
                registered??;
                eprintln!("PrintOrder worker ready at {server_address}");
                tokio::select! {
                    signal = tokio::signal::ctrl_c() => Ok(signal?),
                    _ = &mut worker_stopped => Err("Dex worker exited unexpectedly".into()),
                }
            }
            _ = &mut worker_stopped => Err("Dex worker exited during startup".into()),
            signal = tokio::signal::ctrl_c() => Ok(signal?),
        }
    });

    worker.stop();
    thread.join().map_err(|_| "Dex worker thread panicked")??;
    result
}
