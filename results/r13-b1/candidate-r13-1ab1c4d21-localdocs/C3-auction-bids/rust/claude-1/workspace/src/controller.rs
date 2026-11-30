//! Minimal controller: starts the Worker and exposes every user action plus reads.
use crate::lot::*;
use crate::registry::create_registry;
use dex_sdk::*;
use std::path::PathBuf;
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::Duration;

pub struct AuctionController {
    client: Arc<Client>,
    worker: Arc<Worker>,
    worker_thread: Option<JoinHandle<SdkResult<()>>>,
    cache: Arc<BlobCache>,
}

fn transient(e: &SdkError) -> bool {
    !matches!(
        e,
        SdkError::FlowNotFound { .. }
            | SdkError::FlowNotActiveOrNotFound { .. }
            | SdkError::FlowClosing { .. }
            | SdkError::InvalidArgument { .. }
            | SdkError::FlowAlreadyStarted { .. }
    )
}

impl AuctionController {
    /// Starts the Worker and Client (call from a non-async thread); blocks until the Worker is registered.
    pub fn start(server: &str, cache_dir: PathBuf) -> Result<Self, Box<dyn std::error::Error>> {
        let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(cache_dir, 64 * 1024 * 1024, 10_000)?)?);
        let registry = create_registry()?;
        let worker = Arc::new(Worker::try_new(
            registry.clone(),
            Arc::clone(&cache),
            WorkerOptions::new()
                .server_address(server)
                .pull(PullWorkerOptions::new().max_concurrent_tasks(64)),
        )?);
        let client = Arc::new(Client::try_new(registry, Arc::clone(&cache), ClientOptions::new().server_address(server))?);
        let w = Arc::clone(&worker);
        let handle = thread::spawn(move || w.start());
        let reg: Result<(), Box<dyn std::error::Error>> =
            match tokio::runtime::Builder::new_current_thread().enable_all().build()?.block_on(async {
                tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await
            }) {
                Ok(r) => r.map_err(Into::into),
                Err(e) => Err(e.into()),
            };
        if let Err(e) = reg {
            worker.stop();
            let _ = handle.join();
            return Err(e);
        }
        Ok(Self { client, worker, worker_thread: Some(handle), cache })
    }

    pub fn shutdown(mut self) {
        self.worker.stop();
        if let Some(h) = self.worker_thread.take() {
            let _ = h.join();
        }
        let _ = self.cache.close();
    }

    /// Opens a lot (idempotent per lot ID).
    pub fn open_lot(&self, lot_id: &str, spec: LotSpec) -> SdkResult<()> {
        self.client.start_flow_with_options(
            &LotFlow::default(),
            lot_id,
            spec,
            StartFlowOptions::new()
                .request_id(format!("open-{lot_id}"))
                .ignore_already_started(true),
        )?;
        Ok(())
    }

    /// Places a bid. `Err(reason)` is an immediate refusal with the reason for the bidder.
    /// A valid bid is retried through transient failures with one stable request ID.
    pub fn place_bid(&self, lot_id: &str, bidder: &str, amount_cents: i64) -> Result<(), String> {
        validate_bid(bidder, amount_cents)?;
        let request_id = format!("bid-{}", uuid_like());
        let mut delay = Duration::from_millis(50);
        let mut last = String::new();
        for _ in 0..8 {
            let r = self.client.invoke_rpc_with_options(
                lot_id,
                SUBMIT_BID,
                BidInput { bidder: bidder.to_string(), amount_cents },
                RpcInvokeOptions::new().request_id(request_id.clone()),
            );
            match r {
                Ok(receipt) if receipt.accepted => return Ok(()),
                Ok(receipt) => return Err(receipt.reason.unwrap_or_else(|| "refused".into())),
                Err(SdkError::FlowNotActiveOrNotFound { .. }) | Err(SdkError::FlowClosing { .. }) => {
                    return Err("auction has ended".into())
                }
                Err(SdkError::FlowNotFound { .. }) => return Err("no such lot".into()),
                Err(e) if transient(&e) => {
                    last = e.to_string();
                    thread::sleep(delay);
                    delay = (delay * 2).min(Duration::from_secs(2));
                }
                Err(e) => return Err(e.to_string()),
            }
        }
        Err(format!("temporarily unavailable, bid not accepted: {last}"))
    }

    /// Seller ends the auction with a closing note.
    pub fn end_auction(&self, lot_id: &str, note: &str) -> Result<(), String> {
        let request_id = format!("end-{lot_id}");
        for _ in 0..5 {
            match self.client.invoke_rpc_with_options(
                lot_id,
                END_AUCTION,
                note.to_string(),
                RpcInvokeOptions::new().request_id(request_id.clone()),
            ) {
                Ok(r) if r.accepted => return Ok(()),
                Ok(r) => return Err(r.reason.unwrap_or_default()),
                Err(SdkError::FlowNotActiveOrNotFound { .. }) | Err(SdkError::FlowClosing { .. }) => {
                    return Err("auction has already ended".into())
                }
                Err(e) if transient(&e) => thread::sleep(Duration::from_millis(200)),
                Err(e) => return Err(e.to_string()),
            }
        }
        Err("temporarily unavailable".into())
    }

    /// Reads one page (newest first, 50 bids) plus open/ended status. `before_seq` pages back.
    pub fn read_lot(&self, lot_id: &str, before_seq: Option<u64>) -> SdkResult<LotView> {
        self.client.invoke_rpc(lot_id, GET_LOT_VIEW, ViewRequest { before_seq })
    }
}

fn uuid_like() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static N: AtomicU64 = AtomicU64::new(0);
    let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    format!("{t:x}-{}-{:x}", std::process::id(), N.fetch_add(1, Ordering::Relaxed))
}
