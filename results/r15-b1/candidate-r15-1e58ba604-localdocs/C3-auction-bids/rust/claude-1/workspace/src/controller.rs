//! Minimal controller: starts the Worker, and triggers/reads every user action.
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use dex_sdk::{
    BlobCache, BlobCacheConfig, Client, ClientOptions, GrpcCode, IdReusePolicy, PullWorkerOptions,
    RpcInvokeOptions, SdkError, SdkResult, StartFlowOptions, Worker, WorkerOptions,
};

use crate::lot::*;

pub struct DexRuntime {
    pub client: Arc<Client>,
    worker: Option<Arc<Worker>>,
    worker_thread: Option<JoinHandle<SdkResult<()>>>,
    cache: Arc<BlobCache>,
}

impl DexRuntime {
    pub fn start(address: &str, cache_dir: &str, with_worker: bool) -> Result<Self, Box<dyn std::error::Error>> {
        let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(cache_dir, 64 << 20, 10_000)?)?);
        let registry = create_registry()?;
        let (mut worker, mut worker_thread) = (None, None);
        if with_worker {
            let w = Arc::new(Worker::try_new(
                registry.clone(),
                Arc::clone(&cache),
                WorkerOptions::new()
                    .server_address(address)
                    .pull(PullWorkerOptions::new().max_concurrent_tasks(16)),
            )?);
            let running = Arc::clone(&w);
            worker_thread = Some(thread::spawn(move || running.start()));
            let rt = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
            rt.block_on(async {
                tokio::time::timeout(Duration::from_secs(30), w.wait_pull_registered()).await
            })??;
            worker = Some(w);
        }
        let client = Arc::new(Client::try_new(
            registry,
            Arc::clone(&cache),
            ClientOptions::new().server_address(address),
        )?);
        Ok(Self { client, worker, worker_thread, cache })
    }

    pub fn shutdown(mut self) {
        if let Some(w) = self.worker.take() {
            w.stop();
        }
        if let Some(t) = self.worker_thread.take() {
            if let Ok(Err(e)) = t.join() {
                eprintln!("worker stopped with error: {e}");
            }
        }
        let _ = self.cache.close();
    }
}

/// Seller lists a lot. Safe to repeat for the same lot ID.
pub fn open_lot(client: &Client, lot_id: &str, description: &str, idle_seconds: Option<u64>) -> SdkResult<()> {
    let input = LotInput { lot_id: lot_id.into(), description: description.into(), idle_seconds };
    let options = StartFlowOptions::new()
        .request_id(format!("open-{lot_id}"))
        .ignore_already_started(true)
        .id_reuse_policy(IdReusePolicy::Disallow)
        .initial_attribute(&LOT, LotState::default());
    client.start_flow_with_options(&AuctionLotFlow::default(), lot_id, input, options).map(|_| ())
}

static SEQ: AtomicU64 = AtomicU64::new(0);

fn retryable(e: &SdkError) -> bool {
    match e {
        SdkError::RequestTimeout { .. } => true,
        SdkError::Service { service } => matches!(
            service.code(),
            GrpcCode::ResourceExhausted | GrpcCode::Unavailable | GrpcCode::DeadlineExceeded | GrpcCode::Aborted
        ),
        SdkError::RpcLockConflict { .. } => true,
        _ => false,
    }
}

fn call_with_retry(
    client: &Client,
    lot_id: &str,
    rpc: Rpc2,
) -> Result<Receipt, String> {
    // One request ID per logical action: a repeat after an unknown outcome never doubles it.
    let id = format!(
        "{}-{}-{}",
        std::process::id(),
        SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0),
        SEQ.fetch_add(1, Ordering::Relaxed)
    );
    let mut delay = Duration::from_millis(50);
    for attempt in 0..40 {
        let options = RpcInvokeOptions::new().request_id(id.clone());
        let result = match &rpc {
            Rpc2::Bid(b) => client.invoke_rpc_with_options(lot_id, PLACE_BID, b.clone(), options),
            Rpc2::End(n) => client.invoke_rpc_with_options(lot_id, END_AUCTION, n.clone(), options),
        };
        match result {
            Ok(r) => return Ok(r),
            Err(SdkError::FlowClosing { .. }) | Err(SdkError::FlowNotActiveOrNotFound { .. }) => {
                return Ok(Receipt { accepted: false, reason: Some("the auction has ended".into()) })
            }
            Err(e) if retryable(&e) && attempt < 39 => {
                thread::sleep(delay);
                delay = (delay * 2).min(Duration::from_secs(2));
            }
            Err(e) => return Err(e.to_string()),
        }
    }
    Err("gave up".into())
}

enum Rpc2 {
    Bid(BidRequest),
    End(String),
}

/// Bidder places a bid (amount in US cents). Invalid bids are refused at once with a reason.
pub fn place_bid(client: &Client, lot_id: &str, bidder: &str, amount_cents: i64) -> Result<Receipt, String> {
    if bidder.trim().is_empty() {
        return Ok(Receipt { accepted: false, reason: Some("a bid needs a bidder".into()) });
    }
    if amount_cents <= 0 {
        return Ok(Receipt { accepted: false, reason: Some("the bid amount must be greater than zero".into()) });
    }
    call_with_retry(client, lot_id, Rpc2::Bid(BidRequest { bidder: bidder.into(), amount_cents }))
}

/// Seller ends the auction with a closing note.
pub fn end_auction(client: &Client, lot_id: &str, note: &str) -> Result<Receipt, String> {
    call_with_retry(client, lot_id, Rpc2::End(note.into()))
}

/// Open/ended and how it ended, plus counts. Needs no Worker.
pub fn lot_state(client: &Client, lot_id: &str) -> SdkResult<LotState> {
    let (state,) = client.get_attributes(lot_id, (&LOT,))?;
    Ok(state.unwrap_or_default())
}

/// One page of bids, newest first, 50 per page; page 0 is the newest.
pub fn bids_page(client: &Client, lot_id: &str, page: u32) -> SdkResult<BidPage> {
    client.invoke_rpc(lot_id, GET_BIDS, page)
}
