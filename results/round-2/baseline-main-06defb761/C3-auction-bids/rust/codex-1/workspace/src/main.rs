use dex_auction::*;
use dex_sdk::*;
use std::{
    io::{self, BufRead},
    path::PathBuf,
    sync::Arc,
    thread,
    time::Duration,
};

fn retry_conflict<T>(mut f: impl FnMut() -> SdkResult<T>) -> SdkResult<T> {
    let mut delay = 1;
    loop {
        match f() {
            Err(SdkError::RpcLockConflict { .. }) => {
                thread::sleep(Duration::from_millis(delay));
                delay = (delay * 2).min(100);
            }
            result => return result,
        }
    }
}
fn command(client: &Client, line: &str) -> Result<String, Box<dyn std::error::Error>> {
    let v: serde_json::Value = serde_json::from_str(line)?;
    let field = |name: &str| -> Result<&str, Box<dyn std::error::Error>> {
        Ok(v.get(name)
            .and_then(|x| x.as_str())
            .ok_or_else(|| format!("missing {name}"))?)
    };
    let id = field("lot")?;
    let result = match field("action")? {
        "start" => {
            let request_id = field("request_id")?;
            let opts = StartFlowOptions::new()
                .request_id(request_id)
                .ignore_already_started(true)
                .id_reuse_policy(IdReusePolicy::Disallow)
                .initial_attribute(&STATE, AuctionState::new());
            let run = client.start_flow_with_options(&AuctionFlow::default(), id, (), opts)?;
            serde_json::json!({"run": run})
        }
        "bid" => {
            let bid = BidRequest {
                bidder: field("bidder")?.to_string(),
                amount_cents: v
                    .get("amount_cents")
                    .and_then(|x| x.as_i64())
                    .ok_or("missing integer amount_cents")?,
            };
            serde_json::to_value(retry_conflict(|| {
                client.invoke_rpc(id, PLACE_BID, bid.clone())
            })?)?
        }
        "end" => {
            let note = field("note")?.to_string();
            serde_json::to_value(retry_conflict(|| {
                client.invoke_rpc(id, END_AUCTION, note.clone())
            })?)?
        }
        "read" => serde_json::to_value(client.invoke_rpc(
            id,
            READ_AUCTION,
            PageRequest {
                before_sequence: v.get("before_sequence").and_then(|x| x.as_u64()),
            },
        )?)?,
        _ => return Err("unknown action".into()),
    };
    Ok(result.to_string())
}
fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .init();
    let address = std::env::var("DEX_ADDRESS").unwrap_or_else(|_| "http://127.0.0.1:8801".into());
    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(
        PathBuf::from(".auction-cache"),
        64 * 1024 * 1024,
        10_000,
    )?)?);
    let registry = registry()?;
    let worker = Arc::new(Worker::try_new(
        registry.clone(),
        Arc::clone(&cache),
        WorkerOptions::new()
            .server_address(&address)
            .pull(PullWorkerOptions::new().max_concurrent_tasks(16)),
    )?);
    let client = Client::try_new(
        registry,
        Arc::clone(&cache),
        ClientOptions::new().server_address(&address),
    )?;
    let w = Arc::clone(&worker);
    let handle = thread::spawn(move || w.start());
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let registered = runtime.block_on(async {
        tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await
    });
    if !matches!(registered, Ok(Ok(()))) {
        eprintln!("worker registration failed: {registered:?}");
        worker.stop();
        let _ = handle.join();
        return Err("worker registration failed".into());
    }
    drop(runtime);
    for line in io::stdin().lock().lines() {
        match line {
            Ok(line) => match command(&client, &line) {
                Ok(value) => println!("{value}"),
                Err(e) => println!("{}", serde_json::json!({"error": e.to_string()})),
            },
            Err(e) => {
                eprintln!("stdin: {e}");
                break;
            }
        }
    }
    worker.stop();
    handle.join().map_err(|_| "worker thread panicked")??;
    cache.close()?;
    Ok(())
}
