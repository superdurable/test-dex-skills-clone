mod controller;
mod flow;
mod services;

use std::{env, fs, sync::Arc, thread, time::Duration};

use anyhow::{Context, Result, anyhow, bail, ensure};
use dex_sdk::{
    BlobCache, BlobCacheConfig, Client, ClientOptions, PullWorkerOptions, Worker, WorkerOptions,
};
use tokio::sync::oneshot;

use crate::{
    flow::{AmbulanceDispatch, Incident},
    services::Services,
};

enum Command {
    Worker,
    Start(Incident),
    State(String),
    Wait(String, Duration),
}

const USAGE: &str = "Usage:
  ambulance-dispatch worker
  ambulance-dispatch start <incident-number> <caller-address>
  ambulance-dispatch state <incident-number>
  ambulance-dispatch wait <incident-number> [timeout-seconds]";

fn main() -> Result<()> {
    let args: Vec<String> = env::args().skip(1).collect();
    let command = match args.as_slice() {
        [] => {
            println!("{USAGE}");
            return Ok(());
        }
        [flag] if flag == "--help" || flag == "-h" => {
            println!("{USAGE}");
            return Ok(());
        }
        [mode] if mode == "worker" => Command::Worker,
        [mode, incident_number, address] if mode == "start" => Command::Start(Incident {
            incident_number: incident_number.clone(),
            address: address.clone(),
        }),
        [mode, incident] if mode == "state" => Command::State(incident.clone()),
        [mode, incident] if mode == "wait" => {
            Command::Wait(incident.clone(), Duration::from_secs(900))
        }
        [mode, incident, seconds] if mode == "wait" => {
            let seconds: u32 = seconds
                .parse()
                .context("wait timeout must be a positive integer")?;
            ensure!(seconds > 0, "wait timeout must be a positive integer");
            Command::Wait(incident.clone(), Duration::from_secs(u64::from(seconds)))
        }
        _ => bail!("{USAGE}"),
    };

    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .init();
    let server = env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".to_owned());
    let service_url = env::var("DEX_TEST_SERVICES_URL").context("set DEX_TEST_SERVICES_URL")?;
    let flow = AmbulanceDispatch::new(Services::new(&service_url)?);
    let registry = flow.registry()?;
    fs::create_dir_all(".run")?;
    let cache_dir = tempfile::Builder::new()
        .prefix("cache-")
        .tempdir_in(".run")?;
    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(
        cache_dir.path().to_path_buf(),
        32 * 1024 * 1024,
        1_000,
    )?)?);

    let result = (|| match command {
        Command::Worker => run_worker(Worker::try_new(
            registry,
            Arc::clone(&cache),
            WorkerOptions::new()
                .server_address(&server)
                .pull(PullWorkerOptions::new().max_concurrent_tasks(32)),
        )?),
        command => {
            let client = Client::try_new(
                registry,
                Arc::clone(&cache),
                ClientOptions::new().server_address(&server),
            )?;
            let output = match command {
                Command::Start(incident) => controller::start(&client, &flow, incident),
                Command::State(incident) => controller::state(&client, &incident, None),
                Command::Wait(incident, timeout) => {
                    controller::state(&client, &incident, Some(timeout))
                }
                Command::Worker => unreachable!(),
            };
            output.and_then(|output| {
                println!("{}", serde_json::to_string_pretty(&output)?);
                Ok(())
            })
        }
    })();
    let closed = cache.close().context("closing the Dex blob cache");
    result.and(closed)
}

fn run_worker(worker: Worker) -> Result<()> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let worker = Arc::new(worker);
    let running_worker = Arc::clone(&worker);
    let (finished, mut exited) = oneshot::channel();
    let worker_thread = thread::spawn(move || {
        let result = running_worker.start();
        let _ = finished.send(());
        result
    });

    let lifecycle = runtime.block_on(async {
        let shutdown = shutdown_signal();
        tokio::pin!(shutdown);
        tokio::select! {
            _ = &mut exited => bail!("Dex worker exited before registration"),
            result = &mut shutdown => return result,
            result = tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()) => {
                result.context("timed out waiting for Dex worker registration")??;
            }
        }
        tracing::info!("ambulance dispatch worker registered");
        tokio::select! {
            _ = &mut exited => bail!("Dex worker exited unexpectedly"),
            result = &mut shutdown => result,
        }
    });

    worker.stop();
    worker_thread
        .join()
        .map_err(|_| anyhow!("Dex worker thread panicked"))??;
    lifecycle
}

async fn shutdown_signal() -> Result<()> {
    #[cfg(unix)]
    {
        let mut terminate =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
        tokio::select! {
            result = tokio::signal::ctrl_c() => result?,
            _ = terminate.recv() => (),
        }
    }
    #[cfg(not(unix))]
    tokio::signal::ctrl_c().await?;
    Ok(())
}
