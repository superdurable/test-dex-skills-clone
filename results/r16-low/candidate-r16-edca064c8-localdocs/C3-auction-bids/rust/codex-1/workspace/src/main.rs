use std::error::Error;
use std::io;
use std::path::Path;
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use dex_sdk::{
    BlobCache, BlobCacheConfig, Client, ClientOptions, PullWorkerOptions, Worker, WorkerOptions,
};
use lot_auction::auction::PlaceBid;
use lot_auction::controller::Controller;
use lot_auction::registry;
use serde::Serialize;
use uuid::Uuid;

const USAGE: &str = "Usage: lot-auction worker
       lot-auction start LOT [REQUEST_ID]
       lot-auction bid LOT USD [BIDDER [REQUEST_ID]]
       lot-auction close LOT NOTE [REQUEST_ID]
       lot-auction status LOT
       lot-auction bids LOT [CURSOR]
       lot-auction wait LOT [SECONDS]";

fn main() -> Result<(), Box<dyn Error>> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.is_empty() || matches!(args[0].as_str(), "help" | "--help" | "-h") {
        println!("{USAGE}");
        return Ok(());
    }

    let address = std::env::var("DEX_SERVER_ADDRESS").unwrap_or_else(|_| "127.0.0.1:8801".into());
    let local = Path::new(".local");
    std::fs::create_dir_all(local)?;
    let cache_dir = tempfile::Builder::new()
        .prefix("auction-cache-")
        .tempdir_in(local)?;
    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(
        cache_dir.path().to_path_buf(),
        16 * 1024 * 1024,
        1_000,
    )?)?);

    let result = if args.as_slice() == ["worker"] {
        run_worker(&address, Arc::clone(&cache))
    } else {
        run_command(&address, Arc::clone(&cache), &args)
    };
    let cleanup = cache.close();
    result?;
    cleanup?;
    Ok(())
}

fn run_worker(address: &str, cache: Arc<BlobCache>) -> Result<(), Box<dyn Error>> {
    tracing_subscriber::fmt().with_writer(io::stderr).init();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let worker = Arc::new(Worker::try_new(
        registry()?,
        cache,
        WorkerOptions::new()
            .server_address(address)
            .pull(PullWorkerOptions::new().max_concurrent_tasks(32)),
    )?);

    let running_worker = Arc::clone(&worker);
    let (done, stopped) = tokio::sync::oneshot::channel();
    let handle = thread::spawn(move || {
        let result = running_worker.start();
        let _ = done.send(());
        result
    });
    let outcome = runtime.block_on(async {
        let mut terminate =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
        tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await??;
        eprintln!("Auction Worker ready at {address}");
        tokio::select! {
            result = tokio::signal::ctrl_c() => result?,
            _ = terminate.recv() => {},
            _ = stopped => {},
        }
        Ok::<_, Box<dyn Error>>(())
    });
    worker.stop();
    handle
        .join()
        .map_err(|_| io::Error::other("auction Worker panicked"))??;
    outcome
}

fn run_command(
    address: &str,
    cache: Arc<BlobCache>,
    args: &[String],
) -> Result<(), Box<dyn Error>> {
    let client = Client::try_new(
        registry()?,
        cache,
        ClientOptions::new().server_address(address),
    )?;
    let controller = Controller::new(&client);

    match args {
        [action, lot, rest @ ..] if action == "start" && rest.len() <= 1 => {
            let request = request_id(rest.first());
            output(serde_json::json!({
                "run_id": controller.start(lot, &request)?,
                "request_id": request,
            }))?;
        }
        [action, lot, usd, rest @ ..] if action == "bid" && rest.len() <= 2 => {
            let request = request_id(rest.get(1));
            let bid = PlaceBid {
                bidder: rest.first().cloned(),
                usd: usd.clone(),
            };
            output(controller.bid(lot, bid, &request)?)?;
        }
        [action, lot, note, rest @ ..] if action == "close" && rest.len() <= 1 => {
            let request = request_id(rest.first());
            output(controller.close(lot, note.clone(), &request)?)?;
        }
        [action, lot] if action == "status" => output(controller.status(lot)?)?,
        [action, lot, rest @ ..] if action == "bids" && rest.len() <= 1 => {
            let cursor = rest.first().map(|s| s.parse()).transpose()?;
            output(controller.bids(lot, cursor)?)?;
        }
        [action, lot, rest @ ..] if action == "wait" && rest.len() <= 1 => {
            let seconds = rest.first().map(|s| s.parse()).transpose()?.unwrap_or(30);
            output(controller.wait(lot, Duration::from_secs(seconds))?)?;
        }
        _ => return Err(io::Error::new(io::ErrorKind::InvalidInput, USAGE).into()),
    }
    Ok(())
}

fn request_id(provided: Option<&String>) -> String {
    let id = provided
        .cloned()
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    eprintln!("Request ID {id}");
    id
}

fn output(value: impl Serialize) -> Result<(), serde_json::Error> {
    println!("{}", serde_json::to_string(&value)?);
    Ok(())
}
