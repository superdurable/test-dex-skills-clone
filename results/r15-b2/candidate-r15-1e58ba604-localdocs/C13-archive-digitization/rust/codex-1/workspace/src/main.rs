mod controller;
mod flow;
mod services;

use std::{fs, path::Path, sync::Arc, thread, time::Duration};

use dex_sdk::{
    BlobCache, BlobCacheConfig, Client, ClientOptions, PullWorkerOptions, Registry, Worker,
    WorkerOptions,
};
use flow::DigitizationFlow;
use services::{Error, Services};
use tokio::{signal, sync::oneshot, time::timeout};

const USAGE: &str = "Usage: archive-digitization worker | start COLLECTION BOX_COUNT | stop COLLECTION | status COLLECTION";

fn main() {
    if let Err(error) = run() {
        eprintln!("{error}");
        std::process::exit(1);
    }
}

fn run() -> Result<(), Error> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    match args.as_slice() {
        [help] if help == "--help" || help == "-h" => {
            println!("{USAGE}");
            return Ok(());
        }
        [command] if command == "worker" => {}
        [command, _] if command == "stop" || command == "status" => {}
        [command, _, _] if command == "start" => {}
        _ => return Err(USAGE.into()),
    }

    let server = std::env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".into());
    fs::create_dir_all(".local")?;
    let cache_dir = tempfile::Builder::new()
        .prefix("cache-")
        .tempdir_in(".local")?;
    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(
        cache_dir.path().to_path_buf(),
        64 * 1024 * 1024,
        10_000,
    )?)?);

    let result = if args[0] == "worker" {
        run_worker(&server, Arc::clone(&cache))
    } else {
        run_controller(&server, Arc::clone(&cache), &args)
    };
    let closed = cache.close();
    result?;
    closed?;
    Ok(())
}

fn run_controller(server: &str, cache: Arc<BlobCache>, args: &[String]) -> Result<(), Error> {
    let registry = Registry::new().register(DigitizationFlow::default())?;
    let client = Client::try_new(registry, cache, ClientOptions::new().server_address(server))?;
    let output = match args {
        [command, id, count] if command == "start" => {
            serde_json::to_value(controller::start(&client, id.clone(), count.parse()?)?)?
        }
        [command, id] if command == "stop" => {
            serde_json::json!({ "outcome": controller::stop(&client, id)? })
        }
        [_, id] => serde_json::to_value(controller::status(&client, id)?)?,
        _ => return Err(USAGE.into()),
    };
    println!("{}", serde_json::to_string_pretty(&output)?);
    Ok(())
}

fn run_worker(server: &str, cache: Arc<BlobCache>) -> Result<(), Error> {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .init();
    let services = Services::from_env()?;
    let registry = Registry::new().register(DigitizationFlow::with_services(services))?;
    let mut options = WorkerOptions::new().server_address(server).pull(
        PullWorkerOptions::new()
            .app_worker_id(format!("archive-{}", uuid::Uuid::new_v4()))
            .max_concurrent_tasks(16)
            .reserved_rpc_tasks(2)
            .stop_drain_timeout(Duration::from_secs(24 * 60)),
    );
    let definition = Path::new(".local/definitions/DigitizationFlow.json");
    if definition.is_file() {
        options = options.flow_definition_paths([definition]);
    }
    let worker = Arc::new(Worker::try_new(registry, cache, options)?);
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let mut terminate = {
        let _guard = runtime.enter();
        signal::unix::signal(signal::unix::SignalKind::terminate())?
    };
    let (ended_tx, mut ended_rx) = oneshot::channel();
    let running_worker = Arc::clone(&worker);
    let worker_thread = thread::spawn(move || {
        let result = running_worker.start();
        let _ = ended_tx.send(());
        result
    });

    let lifecycle: Result<(), Error> = runtime.block_on(async {
        tokio::select! {
            registration = timeout(Duration::from_secs(30), worker.wait_pull_registered()) => {
                registration??;
            }
            _ = &mut ended_rx => return Err("Worker exited before registration".into()),
            _ = terminate.recv() => return Ok(()),
            result = signal::ctrl_c() => return result.map_err(Into::into),
        }
        eprintln!("Worker ready on {server} (PID {})", std::process::id());
        tokio::select! {
            _ = &mut ended_rx => Err("Worker exited unexpectedly".into()),
            _ = terminate.recv() => Ok(()),
            result = signal::ctrl_c() => result.map_err(Into::into),
        }
    });
    worker.stop();
    worker_thread
        .join()
        .map_err(|_| "Worker thread panicked")??;
    lifecycle
}
