use std::error::Error;
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use clap::{Parser, Subcommand};
use dex_auction::{auction::BidRequest, controller::Controller, registry};
use dex_sdk::{
    BlobCache, BlobCacheConfig, Client, ClientOptions, PullWorkerOptions, Worker, WorkerOptions,
};
use serde::Serialize;
use uuid::Uuid;

type Result<T> = std::result::Result<T, Box<dyn Error>>;

#[derive(Parser)]
#[command(about = "Run and operate a local Dex auction")]
struct Cli {
    #[arg(long, global = true, default_value = "127.0.0.1:8801")]
    server: String,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    Worker,
    Start {
        lot: String,
    },
    Bid {
        lot: String,
        #[arg(long)]
        bidder: Option<String>,
        #[arg(long, allow_negative_numbers = true)]
        cents: Option<i64>,
        #[arg(long)]
        request_id: Option<String>,
    },
    Close {
        lot: String,
        #[arg(long, allow_hyphen_values = true)]
        note: String,
        #[arg(long)]
        request_id: Option<String>,
    },
    Status {
        lot: String,
    },
    Bids {
        lot: String,
        #[arg(long)]
        before: Option<u64>,
    },
}

fn main() -> Result<()> {
    let cli = Cli::parse();
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .init();
    let cache_dir = tempfile::tempdir_in(".")?;
    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(
        cache_dir.path(),
        64 << 20,
        10_000,
    )?)?);
    let result = run(cli, Arc::clone(&cache));
    let closed = cache.close();
    result?;
    closed?;
    Ok(())
}

fn run(cli: Cli, cache: Arc<BlobCache>) -> Result<()> {
    let registry = registry()?;
    if matches!(cli.command, Command::Worker) {
        let worker = Arc::new(Worker::try_new(
            registry,
            cache,
            WorkerOptions::new()
                .server_address(cli.server)
                .pull(PullWorkerOptions::new().max_concurrent_tasks(32)),
        )?);
        return run_worker(worker);
    }

    let client = Client::try_new(
        registry,
        cache,
        ClientOptions::new().server_address(cli.server),
    )?;
    let controller = Controller::new(&client);
    match cli.command {
        Command::Start { lot } => print_json(serde_json::json!({
            "run_id": controller.start(&lot)?,
            "lot": lot,
        })),
        Command::Bid {
            lot,
            bidder,
            cents,
            request_id,
        } => {
            let reply = submit(request_id, |id| {
                controller.bid(
                    &lot,
                    BidRequest {
                        bidder,
                        amount_cents: cents,
                    },
                    id,
                )
            })?;
            print_json(reply)
        }
        Command::Close {
            lot,
            note,
            request_id,
        } => print_json(submit(request_id, |id| controller.close(&lot, note, id))?),
        Command::Status { lot } => print_json(controller.status(&lot)?),
        Command::Bids { lot, before } => print_json(controller.bids(&lot, before)?),
        Command::Worker => unreachable!("worker handled above"),
    }
}

fn submit<T>(
    request_id: Option<String>,
    call: impl FnOnce(&str) -> dex_sdk::SdkResult<T>,
) -> Result<T> {
    let id = request_id.unwrap_or_else(|| Uuid::new_v4().to_string());
    call(&id).map_err(|error| format!("{error} (request ID {id})").into())
}

fn print_json(value: impl Serialize) -> Result<()> {
    println!("{}", serde_json::to_string_pretty(&value)?);
    Ok(())
}

fn run_worker(worker: Arc<Worker>) -> Result<()> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let runner = Arc::clone(&worker);
    let (done_tx, mut done_rx) = tokio::sync::oneshot::channel();
    let process = thread::spawn(move || {
        let result = runner.start();
        let _ = done_tx.send(());
        result
    });
    let outcome = runtime.block_on(async {
        #[cfg(unix)]
        let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
        tokio::select! {
            registered = tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()) => registered??,
            _ = &mut done_rx => return Ok(()),
        }
        eprintln!("Auction worker ready (PID {})", std::process::id());
        #[cfg(unix)]
        tokio::select! {
            signal = tokio::signal::ctrl_c() => signal?,
            _ = terminate.recv() => {},
            _ = &mut done_rx => {},
        }
        #[cfg(not(unix))]
        tokio::select! {
            signal = tokio::signal::ctrl_c() => signal?,
            _ = &mut done_rx => {},
        }
        Ok(())
    });
    worker.stop();
    process
        .join()
        .map_err(|_| "auction worker thread panicked")??;
    outcome
}
