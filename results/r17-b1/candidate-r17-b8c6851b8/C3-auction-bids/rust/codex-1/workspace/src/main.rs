use std::error::Error;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use clap::{Parser, Subcommand};
use dex_auction::{AuctionController, BidReply, BidRequest, registry};
use dex_sdk::{
    BlobCache, BlobCacheConfig, Client, ClientOptions, PullWorkerOptions, Worker, WorkerOptions,
};
use serde::Serialize;
use uuid::Uuid;

type CliResult<T> = Result<T, Box<dyn Error>>;

#[derive(Parser)]
#[command(about = "Run the Dex auction worker or control one lot")]
struct Args {
    #[arg(long, env = "DEX_SERVER", default_value = "127.0.0.1:8801")]
    server: String,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Serve auction flows until interrupted.
    Worker,
    /// Open the given lot.
    Start {
        lot: String,
        #[arg(long)]
        request_id: Option<String>,
    },
    /// Place a bid using an amount in US dollars, such as 12.50.
    Bid {
        lot: String,
        #[arg(allow_negative_numbers = true)]
        amount: String,
        #[arg(long)]
        bidder: Option<String>,
        #[arg(long)]
        request_id: Option<String>,
    },
    /// End the auction as the seller.
    Close {
        lot: String,
        note: String,
        #[arg(long)]
        request_id: Option<String>,
    },
    /// Show whether the auction is open or how it ended.
    Status { lot: String },
    /// List up to 50 bids in descending acceptance order.
    Bids {
        lot: String,
        #[arg(long)]
        before: Option<u64>,
    },
}

fn main() -> CliResult<()> {
    let Args { server, command } = Args::parse();
    // A private cache directory lets separate controller invocations run concurrently.
    let cache_dir = PathBuf::from(".local/cache").join(Uuid::new_v4().to_string());
    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(
        &cache_dir,
        64 * 1024 * 1024,
        10_000,
    )?)?);
    let result = match command {
        Command::Worker => run_worker(&server, Arc::clone(&cache)),
        command => run_command(&server, Arc::clone(&cache), command),
    };
    let closed = cache.close();
    let removed = std::fs::remove_dir_all(&cache_dir);
    result?;
    closed?;
    removed?;
    Ok(())
}

fn run_command(server: &str, cache: Arc<BlobCache>, command: Command) -> CliResult<()> {
    let client = Client::try_new(
        registry()?,
        cache,
        ClientOptions::new().server_address(server),
    )?;
    let auction = AuctionController::new(&client);
    match command {
        Command::Start { lot, request_id } => {
            let id = operation_id(request_id);
            let run_id = auction.start(&lot, &id).map_err(|e| action_error(&id, e))?;
            print_json(&serde_json::json!({ "lot": lot, "run_id": run_id, "request_id": id }))
        }
        Command::Bid {
            lot,
            amount,
            bidder,
            request_id,
        } => {
            let Some(amount_cents) = parse_dollars(&amount) else {
                return print_json(&BidReply::Refused {
                    reason: "Use a US dollar amount with at most two decimal places.".into(),
                });
            };
            let id = operation_id(request_id);
            let result = auction
                .bid(
                    &lot,
                    &id,
                    BidRequest {
                        bidder,
                        amount_cents,
                    },
                )
                .map_err(|e| action_error(&id, e))?;
            print_json(&result)
        }
        Command::Close {
            lot,
            note,
            request_id,
        } => {
            let id = operation_id(request_id);
            print_json(
                &auction
                    .close(&lot, &id, note)
                    .map_err(|e| action_error(&id, e))?,
            )
        }
        Command::Status { lot } => print_json(&auction.status(&lot)?),
        Command::Bids { lot, before } => print_json(&auction.bids(&lot, before)?),
        Command::Worker => unreachable!(),
    }
}

fn run_worker(server: &str, cache: Arc<BlobCache>) -> CliResult<()> {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .init();
    let worker = Arc::new(Worker::try_new(
        registry()?,
        cache,
        WorkerOptions::new()
            .server_address(server)
            .pull(PullWorkerOptions::new().max_concurrent_tasks(16)),
    )?);
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let (finished, mut stopped) = tokio::sync::oneshot::channel();
    let running_worker = Arc::clone(&worker);
    let thread = std::thread::spawn(move || {
        let result = running_worker.start();
        let _ = finished.send(());
        result
    });
    let result: CliResult<()> = runtime.block_on(async {
        let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
        tokio::select! {
            ready = tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()) => ready??,
            _ = &mut stopped => return Ok(()),
            _ = terminate.recv() => return Ok(()),
            signal = tokio::signal::ctrl_c() => return Ok(signal?),
        }
        eprintln!("Auction worker ready on {server} (PID {})", std::process::id());
        tokio::select! {
            _ = &mut stopped => Ok(()),
            _ = terminate.recv() => Ok(()),
            signal = tokio::signal::ctrl_c() => Ok(signal?),
        }
    });
    worker.stop();
    let worker_result = thread
        .join()
        .map_err(|_| "auction worker thread panicked")?;
    worker_result?;
    result?;
    Ok(())
}

fn operation_id(explicit: Option<String>) -> String {
    explicit.unwrap_or_else(|| Uuid::new_v4().to_string())
}

fn action_error(id: &str, error: dex_sdk::SdkError) -> String {
    format!("{error} (request ID {id})")
}

fn print_json(value: &impl Serialize) -> CliResult<()> {
    println!("{}", serde_json::to_string_pretty(value)?);
    Ok(())
}

fn parse_dollars(input: &str) -> Option<i64> {
    let negative = input.starts_with('-');
    let digits = input.trim_start_matches(['-', '+']);
    if input.len() - digits.len() > 1 {
        return None;
    }
    let (whole, fraction) = digits.split_once('.').unwrap_or((digits, ""));
    if whole.is_empty() && fraction.is_empty() || fraction.len() > 2 {
        return None;
    }
    if !whole
        .bytes()
        .chain(fraction.bytes())
        .all(|byte| byte.is_ascii_digit())
    {
        return None;
    }
    let dollars = if whole.is_empty() {
        0
    } else {
        whole.parse::<i128>().ok()?
    };
    let cents = match fraction.len() {
        0 => 0,
        1 => fraction.parse::<i128>().ok()? * 10,
        _ => fraction.parse::<i128>().ok()?,
    };
    let amount = dollars.checked_mul(100)?.checked_add(cents)?;
    i64::try_from(if negative { -amount } else { amount }).ok()
}
