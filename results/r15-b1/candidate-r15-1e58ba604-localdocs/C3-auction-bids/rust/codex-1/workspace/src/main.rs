use std::{error::Error, path::PathBuf, sync::Arc, thread, time::Duration};

use clap::{Parser, Subcommand};
use dex_auction::{controller::Controller, flow::BidInput, registry};
use dex_sdk::{
    BlobCache, BlobCacheConfig, Client, ClientOptions, PullWorkerOptions, Worker, WorkerOptions,
};
use serde::Serialize;
use uuid::Uuid;

#[derive(Parser)]
#[command(about = "Run the Dex auction worker or control a lot")]
struct Cli {
    #[arg(long, env = "DEX_SERVER", default_value = "127.0.0.1:8801")]
    server: String,
    #[arg(long, env = "AUCTION_CACHE_ROOT", default_value = ".local/cache")]
    cache_root: PathBuf,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    Worker,
    Start {
        lot_id: String,
        #[arg(long)]
        request_id: Option<String>,
    },
    Bid {
        lot_id: String,
        #[arg(long)]
        bidder: Option<String>,
        #[arg(long, default_value = "", allow_hyphen_values = true)]
        amount: String,
        #[arg(long)]
        request_id: Option<String>,
    },
    End {
        lot_id: String,
        #[arg(long, allow_hyphen_values = true)]
        note: String,
        #[arg(long)]
        request_id: Option<String>,
    },
    Status {
        lot_id: String,
    },
    Bids {
        lot_id: String,
        #[arg(long)]
        before: Option<u64>,
    },
}

fn request_id(supplied: Option<String>) -> String {
    supplied.unwrap_or_else(|| Uuid::new_v4().to_string())
}

fn print_json(value: impl Serialize) -> Result<(), Box<dyn Error>> {
    println!("{}", serde_json::to_string_pretty(&value)?);
    Ok(())
}

fn main() -> Result<(), Box<dyn Error>> {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .init();
    let cli = Cli::parse();
    let cache_dir = cli.cache_root.join(Uuid::new_v4().to_string());
    std::fs::create_dir_all(&cache_dir)?;
    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(
        cache_dir.clone(),
        64 * 1024 * 1024,
        10_000,
    )?)?);
    let result = if matches!(cli.command, Command::Worker) {
        run_worker(&cli.server, Arc::clone(&cache))
    } else {
        run_command(cli.command, &cli.server, Arc::clone(&cache))
    };
    let cache_result = cache.close();
    drop(cache);
    let cleanup = std::fs::remove_dir_all(cache_dir);
    result?;
    cache_result?;
    cleanup?;
    Ok(())
}

fn run_command(
    command: Command,
    server: &str,
    cache: Arc<BlobCache>,
) -> Result<(), Box<dyn Error>> {
    let client = Client::try_new(
        registry()?,
        cache,
        ClientOptions::new().server_address(server),
    )?;
    let controller = Controller::new(&client);
    match command {
        Command::Worker => unreachable!(),
        Command::Start {
            lot_id,
            request_id: id,
        } => {
            let request_id = request_id(id);
            let run_id = controller
                .start(&lot_id, &request_id)
                .inspect_err(|_| eprintln!("Request ID {request_id}"))?;
            print_json(serde_json::json!({"lot_id": lot_id, "run_id": run_id}))
        }
        Command::Bid {
            lot_id,
            bidder,
            amount,
            request_id: id,
        } => {
            let request_id = request_id(id);
            let input = BidInput {
                bidder,
                amount_usd: amount,
            };
            print_json(
                controller
                    .bid(&lot_id, &request_id, input)
                    .inspect_err(|_| eprintln!("Request ID {request_id}"))?,
            )
        }
        Command::End {
            lot_id,
            note,
            request_id: id,
        } => {
            let request_id = request_id(id);
            print_json(
                controller
                    .end(&lot_id, &request_id, note)
                    .inspect_err(|_| eprintln!("Request ID {request_id}"))?,
            )
        }
        Command::Status { lot_id } => print_json(controller.status(&lot_id)?),
        Command::Bids { lot_id, before } => print_json(controller.bids(&lot_id, before)?),
    }
}

fn run_worker(server: &str, cache: Arc<BlobCache>) -> Result<(), Box<dyn Error>> {
    use tokio::signal::unix::{SignalKind, signal};

    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let worker = Arc::new(Worker::try_new(
        registry()?,
        cache,
        WorkerOptions::new()
            .server_address(server)
            .pull(PullWorkerOptions::new().max_concurrent_tasks(32)),
    )?);
    let (mut interrupt, mut terminate) = runtime.block_on(async {
        Ok::<_, std::io::Error>((
            signal(SignalKind::interrupt())?,
            signal(SignalKind::terminate())?,
        ))
    })?;
    let (exited, mut exit) = tokio::sync::oneshot::channel();
    let running_worker = Arc::clone(&worker);
    let worker_thread = thread::spawn(move || {
        let result = running_worker.start();
        let _ = exited.send(());
        result
    });
    let result: Result<(), Box<dyn Error>> = runtime.block_on(async {
        tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await??;
        eprintln!("Auction worker ready (PID {})", std::process::id());
        tokio::select! {
            _ = interrupt.recv() => Ok(()),
            _ = terminate.recv() => Ok(()),
            _ = &mut exit => Err("worker exited unexpectedly".into()),
        }
    });
    worker.stop();
    worker_thread
        .join()
        .map_err(|_| "worker thread panicked")??;
    result
}
