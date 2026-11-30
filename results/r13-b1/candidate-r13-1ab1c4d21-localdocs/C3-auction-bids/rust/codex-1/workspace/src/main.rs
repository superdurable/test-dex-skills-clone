use std::error::Error;
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use dex_auction::controller::{Controller, registry};
use dex_auction::{BidInput, BidResult};
use dex_blob_cache::{BlobCache, BlobCacheConfig};
use dex_sdk::{Client, ClientOptions, PullWorkerOptions, Worker, WorkerOptions};
use serde::Serialize;
use tempfile::TempDir;
use uuid::Uuid;

type AppResult<T> = Result<T, Box<dyn Error>>;

const USAGE: &str = "dex-auction worker
dex-auction start LOT
dex-auction bid LOT BIDDER USD [REQUEST_UUID]
dex-auction end LOT NOTE [REQUEST_UUID]
dex-auction status LOT
dex-auction bids LOT [BEFORE]

Set DEX_ADDRESS to the local Dex gRPC address (default 127.0.0.1:8801).
Use an empty BIDDER to exercise missing-bidder validation.";

fn main() {
    if let Err(error) = run() {
        eprintln!("{error}");
        std::process::exit(1);
    }
}

fn run() -> AppResult<()> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    let address = std::env::var("DEX_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".into());
    match args.as_slice() {
        [] => return Err(USAGE.into()),
        [help] if help == "--help" || help == "-h" => {
            println!("{USAGE}");
            return Ok(());
        }
        [command] if command == "worker" => return run_worker(&address),
        _ => {}
    }

    let (_cache_dir, cache) = open_cache()?;
    let client = Client::try_new(
        registry()?,
        Arc::clone(&cache),
        ClientOptions::new().server_address(&address),
    )?;
    let result = dispatch(&Controller::new(client), &args);
    let closed = cache.close();
    result?;
    closed?;
    Ok(())
}

fn dispatch(controller: &Controller, args: &[String]) -> AppResult<()> {
    match args {
        [command, lot] if command == "start" => {
            print_json(serde_json::json!({"lot": lot, "run_id": controller.start(lot)?}))
        }
        [command, lot, bidder, amount, rest @ ..] if command == "bid" && rest.len() <= 1 => {
            let Some(amount_cents) = parse_usd(amount) else {
                return print_json(BidResult::Invalid {
                    reason: "enter a positive USD amount with at most two decimal places".into(),
                });
            };
            let input = BidInput {
                bidder: (!bidder.is_empty()).then(|| bidder.clone()),
                amount_cents,
            };
            print_json(controller.bid(lot, input, request_id(rest)?)?)
        }
        [command, lot, note, rest @ ..] if command == "end" && rest.len() <= 1 => {
            print_json(controller.end(lot, note.clone(), request_id(rest)?)?)
        }
        [command, lot] if command == "status" => print_json(controller.status(lot)?),
        [command, lot, rest @ ..] if command == "bids" && rest.len() <= 1 => {
            let before = rest.first().map(|value| value.parse()).transpose()?;
            print_json(controller.bids(lot, before)?)
        }
        _ => Err(USAGE.into()),
    }
}

fn print_json(value: impl Serialize) -> AppResult<()> {
    println!("{}", serde_json::to_string(&value)?);
    Ok(())
}

fn request_id(args: &[String]) -> AppResult<Uuid> {
    Ok(args
        .first()
        .map(|value| Uuid::parse_str(value))
        .transpose()?
        .unwrap_or_else(Uuid::new_v4))
}

fn parse_usd(amount: &str) -> Option<i64> {
    let amount = amount.trim();
    let negative = amount.starts_with('-');
    let amount = amount.strip_prefix(['+', '-']).unwrap_or(amount);
    let (dollars, fraction) = amount.split_once('.').unwrap_or((amount, ""));
    if amount.is_empty()
        || (dollars.is_empty() && fraction.is_empty())
        || fraction.len() > 2
        || !dollars
            .bytes()
            .chain(fraction.bytes())
            .all(|digit| digit.is_ascii_digit())
    {
        return None;
    }
    let dollars = if dollars.is_empty() {
        0
    } else {
        dollars.parse::<i64>().ok()?
    };
    let cents = match fraction.len() {
        0 => 0,
        1 => fraction.parse::<i64>().ok()? * 10,
        _ => fraction.parse::<i64>().ok()?,
    };
    let cents = dollars.checked_mul(100)?.checked_add(cents)?;
    Some(if negative { -cents } else { cents })
}

fn open_cache() -> AppResult<(TempDir, Arc<BlobCache>)> {
    std::fs::create_dir_all(".local")?;
    let directory = tempfile::Builder::new()
        .prefix("blob-cache-")
        .tempdir_in(".local")?;
    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(
        directory.path(),
        64 * 1024 * 1024,
        10_000,
    )?)?);
    Ok((directory, cache))
}

fn run_worker(address: &str) -> AppResult<()> {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .init();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let (_cache_dir, cache) = open_cache()?;
    let worker = Arc::new(Worker::try_new(
        registry()?,
        Arc::clone(&cache),
        WorkerOptions::new()
            .server_address(address)
            .pull(PullWorkerOptions::new().max_concurrent_tasks(16)),
    )?);
    let running_worker = Arc::clone(&worker);
    let (stopped, worker_exited) = tokio::sync::oneshot::channel();
    let worker_thread = thread::spawn(move || {
        let result = running_worker.start();
        let _ = stopped.send(());
        result
    });

    let result = runtime.block_on(async {
        let mut worker_exited = worker_exited;
        tokio::select! {
            registration = tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()) => {
                registration??;
            }
            _ = &mut worker_exited => return Err("Dex Worker exited before registration".into()),
        }
        eprintln!("Dex auction Worker registered at {address} (PID {})", std::process::id());
        tokio::select! {
            signal = tokio::signal::ctrl_c() => signal.map_err(Into::into),
            _ = &mut worker_exited => Err("Dex Worker exited".into()),
        }
    });
    worker.stop();
    let stopped = worker_thread.join().map_err(|_| "Dex Worker panicked")?;
    cache.close()?;
    stopped?;
    result
}
