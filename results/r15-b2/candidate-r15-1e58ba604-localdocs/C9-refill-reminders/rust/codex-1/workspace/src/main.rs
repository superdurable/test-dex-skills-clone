mod controller;
mod flow;
mod sms;

use std::sync::Arc;
use std::thread;
use std::time::Duration;

use anyhow::{Context, Result, anyhow, ensure};
use clap::{Parser, Subcommand};
use dex_sdk::{
    BlobCache, BlobCacheConfig, Client, ClientOptions, PullWorkerOptions, Registry, Worker,
    WorkerOptions,
};
use serde_json::json;

use crate::flow::{EndReason, PrescriptionRefillReminders};
use crate::sms::SmsGateway;

#[derive(Parser)]
#[command(about = "Durable prescription refill reminders")]
struct Args {
    #[arg(long, env = "DEX_SERVER_ADDRESS", default_value = "127.0.0.1:8801")]
    dex_address: String,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Run the Dex Worker for reminder flows.
    Worker,
    /// Start reminders for a new fill.
    Start {
        fill_id: String,
        phone_number: String,
        first_reminder: String,
    },
    /// End reminders because the prescription was refilled.
    Refill { fill_id: String },
    /// End reminders because the patient replied STOP.
    Stop { fill_id: String },
    /// Read reminder state, including the count and end reason.
    Status { fill_id: String },
}

fn main() -> Result<()> {
    let args = Args::parse();
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .init();
    let is_worker = matches!(args.command, Command::Worker);
    let gateway = if is_worker {
        let url = std::env::var("DEX_TEST_SERVICES_URL")
            .context("DEX_TEST_SERVICES_URL is required for the Worker")?;
        Some(SmsGateway::new(&url)?)
    } else {
        None
    };
    let registry = Registry::new().register(PrescriptionRefillReminders::new(gateway))?;
    let directory = tempfile::Builder::new()
        .prefix(".refill-cache-")
        .tempdir_in(".")?;
    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(
        directory.path(),
        64 * 1024 * 1024,
        10_000,
    )?)?);
    let result = if is_worker {
        run_worker(registry, Arc::clone(&cache), &args.dex_address)
    } else {
        run_controller(registry, Arc::clone(&cache), args)
    };
    let closed = cache.close();
    result?;
    closed?;
    Ok(())
}

fn run_controller(registry: Registry, cache: Arc<BlobCache>, args: Args) -> Result<()> {
    let client = Client::try_new(
        registry,
        cache,
        ClientOptions::new().server_address(args.dex_address),
    )?;
    let output = match args.command {
        Command::Start {
            fill_id,
            phone_number,
            first_reminder,
        } => {
            check_fill_id(&fill_id)?;
            let run_id = controller::start(&client, &fill_id, phone_number, first_reminder)?;
            json!({ "fill_id": fill_id, "run_id": run_id })
        }
        Command::Refill { fill_id } => {
            check_fill_id(&fill_id)?;
            let reason = controller::end(&client, &fill_id, EndReason::Refilled)?;
            json!({ "fill_id": fill_id, "ended_by": reason })
        }
        Command::Stop { fill_id } => {
            check_fill_id(&fill_id)?;
            let reason = controller::end(&client, &fill_id, EndReason::Stop)?;
            json!({ "fill_id": fill_id, "ended_by": reason })
        }
        Command::Status { fill_id } => {
            check_fill_id(&fill_id)?;
            serde_json::to_value(controller::status(&client, &fill_id)?)?
        }
        Command::Worker => unreachable!("Worker commands are dispatched separately"),
    };
    println!("{output}");
    Ok(())
}

fn check_fill_id(fill_id: &str) -> Result<()> {
    ensure!(!fill_id.trim().is_empty(), "fill ID is required");
    Ok(())
}

fn run_worker(registry: Registry, cache: Arc<BlobCache>, address: &str) -> Result<()> {
    let worker = Arc::new(Worker::try_new(
        registry,
        cache,
        WorkerOptions::new().server_address(address).pull(
            PullWorkerOptions::new()
                .max_concurrent_tasks(16)
                .reserved_rpc_tasks(4),
        ),
    )?);
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let (finished, mut exit) = tokio::sync::oneshot::channel();
    let running_worker = Arc::clone(&worker);
    let thread = thread::spawn(move || {
        let result = running_worker.start();
        let _ = finished.send(());
        result
    });
    let lifecycle = runtime.block_on(async {
        tokio::select! {
            result = tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()) => {
                result.context("waiting for Dex Worker registration")??;
            }
            _ = &mut exit => return Err(anyhow!("Worker exited before registration")),
        }
        eprintln!("Prescription reminder Worker ready at {address}");
        tokio::select! {
            result = shutdown_signal() => result,
            _ = &mut exit => Err(anyhow!("Worker exited unexpectedly")),
        }
    });
    worker.stop();
    thread
        .join()
        .map_err(|_| anyhow!("Worker thread panicked"))??;
    lifecycle
}

async fn shutdown_signal() -> Result<()> {
    #[cfg(unix)]
    {
        let mut terminate =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
        tokio::select! {
            result = tokio::signal::ctrl_c() => result?,
            _ = terminate.recv() => {}
        }
    }
    #[cfg(not(unix))]
    tokio::signal::ctrl_c().await?;
    Ok(())
}
