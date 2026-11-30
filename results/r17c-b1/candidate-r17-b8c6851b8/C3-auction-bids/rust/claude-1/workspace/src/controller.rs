//! Minimal controller: starts the lot Flow, triggers every user action, reads state.
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::Duration;

use dex_sdk::*;

use crate::flow::*;

pub fn create_registry() -> SdkResult<Registry> {
    Registry::new().register(LotFlow::default())
}

/// Worker + Client for one process.
pub struct DexRuntime {
    pub client: Arc<Client>,
    worker: Arc<Worker>,
    worker_thread: Option<JoinHandle<SdkResult<()>>>,
    cache: Arc<BlobCache>,
}

impl DexRuntime {
    pub async fn start(server_address: &str, cache_directory: PathBuf) -> Result<DexRuntime, Box<dyn std::error::Error>> {
        let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(cache_directory, 64 * 1024 * 1024, 10_000)?)?);
        let registry = create_registry()?;
        let worker = Arc::new(Worker::try_new(
            registry.clone(),
            Arc::clone(&cache),
            WorkerOptions::new()
                .server_address(server_address)
                .pull(PullWorkerOptions::new().max_concurrent_tasks(64)),
        )?);
        let client = Arc::new(Client::try_new(
            registry,
            Arc::clone(&cache),
            ClientOptions::new().server_address(server_address),
        )?);
        let running = Arc::clone(&worker);
        let worker_thread = thread::spawn(move || running.start());
        let registered: Result<(), Box<dyn std::error::Error>> =
            match tokio::time::timeout(Duration::from_secs(30), worker.wait_pull_registered()).await {
                Ok(result) => result.map_err(Into::into),
                Err(elapsed) => Err(elapsed.into()),
            };
        if let Err(error) = registered {
            worker.stop();
            let _ = worker_thread.join();
            return Err(error);
        }
        Ok(DexRuntime { client, worker, worker_thread: Some(worker_thread), cache })
    }

    pub fn stop(mut self) {
        self.worker.stop();
        if let Some(handle) = self.worker_thread.take() {
            if let Ok(Err(error)) = handle.join() {
                tracing::error!(error = %error, "pull Worker stopped");
            }
        }
        let _ = self.cache.close();
    }
}

#[derive(Debug)]
pub enum AuctionError {
    /// The bid or action was refused, with the reason for the bidder or seller.
    Refused(String),
    LotNotFound,
    /// Temporarily unable to take the request even after retries; the caller may try again.
    Busy,
    Dex(SdkError),
}

#[derive(Clone, Debug, PartialEq)]
pub struct LotState {
    pub open: bool,
    /// None while open; "closed-by-seller" or "unsold-no-bids-for-30-days" once ended.
    pub end_reason: Option<String>,
    pub closing_note: Option<String>,
    /// Bids recorded so far, counting dropped ones.
    pub total_bids: u64,
}

#[derive(Clone, Debug)]
pub struct BidsPage {
    /// Newest first, at most 50.
    pub bids: Vec<Bid>,
    /// Pass back to read the next older page; None when there are no older retained bids.
    pub next_cursor: Option<u64>,
}

/// All calls block; call from `spawn_blocking` in async code.
pub struct AuctionController {
    client: Arc<Client>,
    nonce: AtomicU64,
}

impl AuctionController {
    pub fn new(client: Arc<Client>) -> Self {
        Self { client, nonce: AtomicU64::new(0) }
    }

    /// Opens a lot: the lot id is the Flow id. Starting an existing lot again is a no-op.
    pub fn open_lot(&self, lot_id: &str) -> Result<(), AuctionError> {
        self.open_lot_with_idle_timeout(lot_id, Duration::from_secs(DEFAULT_IDLE_SECS))
    }

    pub fn open_lot_with_idle_timeout(&self, lot_id: &str, idle: Duration) -> Result<(), AuctionError> {
        let request = LotRequest { lot_id: lot_id.to_string(), idle_timeout_secs: idle.as_secs().max(1) };
        self.client
            .start_flow_with_options(
                &LotFlow::default(),
                lot_id,
                request,
                StartFlowOptions::new()
                    .initial_attribute(&STATUS, STATUS_OPEN.to_string())
                    .request_id(format!("open-lot-{lot_id}"))
                    .ignore_already_started(true),
            )
            .map(|_| ())
            .map_err(AuctionError::Dex)
    }

    /// Places a bid. Invalid bids are refused at once with the reason. `bid_id` makes a retry of the
    /// same logical bid apply once; None generates a fresh one.
    pub fn place_bid(&self, lot_id: &str, bidder: &str, amount_usd: f64, bid_id: Option<&str>) -> Result<(), AuctionError> {
        if let Some(reason) = validate_bid(bidder, amount_usd) {
            return Err(AuctionError::Refused(reason));
        }
        let id = match bid_id {
            Some(id) => id.to_string(),
            None => format!("bid-{}-{}-{}", std::process::id(), lot_id, self.nonce.fetch_add(1, Ordering::Relaxed)),
        };
        let outcome = self.invoke(lot_id, PLACE_BID, BidRequest { bidder: bidder.to_string(), amount_usd }, &id)?;
        Self::accepted(outcome)
    }

    /// The seller ends the auction with a closing note. Bids accepted before it still count.
    pub fn end_auction(&self, lot_id: &str, closing_note: &str) -> Result<(), AuctionError> {
        let id = format!("end-{}-{}", lot_id, self.nonce.fetch_add(1, Ordering::Relaxed));
        let outcome = self.invoke(lot_id, END_AUCTION, closing_note.to_string(), &id)?;
        Self::accepted(outcome)
    }

    fn accepted(outcome: Outcome) -> Result<(), AuctionError> {
        match outcome {
            Outcome::Accepted => Ok(()),
            Outcome::Rejected { reason } => Err(AuctionError::Refused(reason)),
        }
    }

    /// Retries transient refusals (lock conflicts, full queue, unavailable) with the same request id.
    fn invoke<I, O>(&self, lot_id: &str, rpc: Rpc<I, O>, input: I, request_id: &str) -> Result<O, AuctionError>
    where
        I: Clone + serde::Serialize + serde::de::DeserializeOwned + Send + Sync + 'static,
        O: serde::Serialize + serde::de::DeserializeOwned + Send + Sync + 'static,
    {
        let mut delay = Duration::from_millis(50);
        for attempt in 0..8 {
            match self.client.invoke_rpc_with_options(
                lot_id,
                rpc.clone(),
                input.clone(),
                RpcInvokeOptions::new().request_id(request_id.to_string()),
            ) {
                Ok(out) => return Ok(out),
                Err(SdkError::FlowNotFound { .. }) => return Err(AuctionError::LotNotFound),
                Err(SdkError::FlowNotActiveOrNotFound { .. }) | Err(SdkError::FlowClosing { .. }) => {
                    return Err(AuctionError::Refused("the auction has ended".to_string()))
                }
                Err(SdkError::RpcLockConflict { .. }) | Err(SdkError::Service { .. }) | Err(SdkError::RequestTimeout { .. })
                    if attempt < 7 =>
                {
                    thread::sleep(delay);
                    delay = (delay * 2).min(Duration::from_secs(2));
                }
                Err(SdkError::RpcLockConflict { .. }) | Err(SdkError::Service { .. }) | Err(SdkError::RequestTimeout { .. }) => {
                    return Err(AuctionError::Busy)
                }
                Err(other) => return Err(AuctionError::Dex(other)),
            }
        }
        Err(AuctionError::Busy)
    }

    fn not_found(error: SdkError) -> AuctionError {
        match error {
            SdkError::FlowNotFound { .. } | SdkError::FlowNotActiveOrNotFound { .. } => AuctionError::LotNotFound,
            other => AuctionError::Dex(other),
        }
    }

    /// Open or ended, and how it ended.
    pub fn lot_state(&self, lot_id: &str) -> Result<LotState, AuctionError> {
        let (status, reason, note, count) = self
            .client
            .get_attributes(lot_id, (&STATUS, &END_REASON, &END_NOTE, &BID_COUNT))
            .map_err(Self::not_found)?;
        Ok(LotState {
            open: status.as_deref().map(|s| s == STATUS_OPEN).unwrap_or(true),
            end_reason: reason,
            closing_note: note,
            total_bids: count.unwrap_or(0),
        })
    }

    /// One page of 50 bids, newest first. `cursor` None starts at the newest bid.
    pub fn bids_page(&self, lot_id: &str, cursor: Option<u64>) -> Result<BidsPage, AuctionError> {
        let count = self.lot_state(lot_id)?.total_bids;
        let mut before = cursor.map(|c| c.min(count + 1)).unwrap_or(count + 1);
        let mut bids: Vec<Bid> = Vec::new();
        while before > 1 && (bids.len() as u64) < CHUNK_SIZE {
            let index = chunk_index_of(before - 1);
            let chunk = self
                .client
                .get_attributes(lot_id, (&BID_CHUNKS.instance(chunk_key(index)),))
                .map_err(Self::not_found)?
                .0;
            let Some(chunk) = chunk else { break }; // dropped: everything older is gone too
            for bid in chunk.iter().rev().filter(|b| b.seq < before) {
                if bids.len() as u64 == CHUNK_SIZE {
                    break;
                }
                bids.push(bid.clone());
            }
            match bids.last() {
                Some(last) if last.seq < before => before = last.seq,
                _ => break,
            }
        }
        let mut next_cursor = None;
        if let Some(last) = bids.last() {
            if last.seq > 1 {
                let older = self
                    .client
                    .get_attributes(lot_id, (&BID_CHUNKS.instance(chunk_key(chunk_index_of(last.seq - 1))),))
                    .map_err(Self::not_found)?
                    .0;
                if older.is_some() {
                    next_cursor = Some(last.seq);
                }
            }
        }
        Ok(BidsPage { bids, next_cursor })
    }
}

impl std::fmt::Display for AuctionError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}
impl std::error::Error for AuctionError {}
