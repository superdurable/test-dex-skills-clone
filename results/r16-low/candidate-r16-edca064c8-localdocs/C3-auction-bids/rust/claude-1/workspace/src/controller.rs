//! Minimal controller: every user action and read, as blocking calls (keep off async executor threads).
use std::sync::Arc;
use std::thread::sleep;
use std::time::Duration;

use dex_sdk::*;

use crate::flow::*;

#[derive(Debug)]
pub enum AuctionError {
    /// The bid was refused right away; the text tells the bidder why.
    Invalid(String),
    /// The lot is not open (ended, or unknown).
    NotOpen(String),
    Dex(SdkError),
}

impl std::fmt::Display for AuctionError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Invalid(r) => write!(f, "bid refused: {r}"),
            Self::NotOpen(r) => write!(f, "{r}"),
            Self::Dex(e) => write!(f, "dex error: {e}"),
        }
    }
}
impl std::error::Error for AuctionError {}

#[derive(Clone, Debug)]
pub struct LotStatus {
    pub open: bool,
    /// Present once ended.
    pub end_reason: Option<EndReason>,
    pub ended_at_ms: Option<u64>,
    pub bids_accepted: u64,
    pub high_bid_cents: Option<i64>,
}

#[derive(Clone, Debug)]
pub struct BidPage {
    /// Newest first, at most 50.
    pub bids: Vec<Bid>,
    /// Pass as `before_seq` to get the next, older page; None when no older bid is kept.
    pub next_before_seq: Option<u64>,
}

pub struct AuctionController {
    client: Arc<Client>,
}

fn is_transient(error: &SdkError) -> bool {
    matches!(
        error,
        SdkError::Service { .. } | SdkError::RpcLockConflict { .. } | SdkError::RequestTimeout { .. }
    )
}

impl AuctionController {
    pub fn new(client: Arc<Client>) -> Self {
        Self { client }
    }

    /// Opens a lot. Idempotent per lot ID. `idle_timeout` defaults to 30 days.
    pub fn open_lot(&self, lot_id: &str, idle_timeout: Option<Duration>) -> Result<(), AuctionError> {
        let secs = idle_timeout.map(|d| d.as_secs().max(1)).unwrap_or(DEFAULT_IDLE_TIMEOUT_SECS);
        let options = StartFlowOptions::new()
            .request_id(format!("open-lot:{lot_id}"))
            .ignore_already_started(true)
            .initial_attribute(&LOT_STATE, LotState::new(secs));
        self.client
            .start_flow_with_options(
                &AuctionLotFlow::default(),
                lot_id,
                LotStart { idle_timeout_secs: Some(secs) },
                options,
            )
            .map(|_| ())
            .map_err(AuctionError::Dex)
    }

    /// Places a bid of `amount_usd` dollars (rounded to cents). Invalid bids fail at once with the reason.
    pub fn place_bid(&self, lot_id: &str, bidder: &str, amount_usd: f64) -> Result<(), AuctionError> {
        if !amount_usd.is_finite() || amount_usd > 9.0e13 {
            return Err(AuctionError::Invalid("the bid amount must be a valid number".into()));
        }
        let amount_cents = (amount_usd * 100.0).round() as i64;
        if amount_usd > 0.0 && amount_cents == 0 {
            return Err(AuctionError::Invalid("the bid amount is below one cent".into()));
        }
        if let Some(reason) = validate_bid(bidder, amount_cents) {
            return Err(AuctionError::Invalid(reason));
        }
        // One request ID per call: repeats after an unknown outcome apply at most once.
        let request_id = format!("bid:{lot_id}:{}", unique_suffix());
        let request = BidRequest { bidder: bidder.to_string(), amount_cents };
        let mut delay = Duration::from_millis(50);
        for attempt in 0..12 {
            let result = self.client.invoke_rpc_with_options(
                lot_id,
                PLACE_BID,
                request.clone(),
                RpcInvokeOptions::new().request_id(request_id.clone()),
            );
            match result {
                Ok(BidReceipt::Accepted) => return Ok(()),
                Ok(BidReceipt::Rejected { reason }) => {
                    return Err(if reason.contains("ended") {
                        AuctionError::NotOpen(reason)
                    } else {
                        AuctionError::Invalid(reason)
                    });
                }
                Err(SdkError::FlowNotActiveOrNotFound { .. }) | Err(SdkError::FlowClosing { .. }) => {
                    return Err(AuctionError::NotOpen("the auction has ended".into()));
                }
                Err(error) if is_transient(&error) && attempt < 11 => {
                    sleep(delay);
                    delay = (delay * 2).min(Duration::from_secs(2));
                }
                Err(error) => return Err(AuctionError::Dex(error)),
            }
        }
        unreachable!()
    }

    /// Seller ends the auction with a closing note; waits until the lot has fully closed.
    /// Returns false when the lot had already ended.
    pub fn end_auction(&self, lot_id: &str, note: &str) -> Result<bool, AuctionError> {
        let request_id = format!("end:{lot_id}");
        let mut delay = Duration::from_millis(50);
        let mut receipt = None;
        for attempt in 0..12 {
            match self.client.invoke_rpc_with_options(
                lot_id,
                END_AUCTION,
                note.to_string(),
                RpcInvokeOptions::new().request_id(request_id.clone()),
            ) {
                Ok(r) => {
                    receipt = Some(r);
                    break;
                }
                Err(SdkError::FlowNotActiveOrNotFound { .. }) | Err(SdkError::FlowClosing { .. }) => {
                    receipt = Some(EndReceipt::AlreadyEnded);
                    break;
                }
                Err(error) if is_transient(&error) && attempt < 11 => {
                    sleep(delay);
                    delay = (delay * 2).min(Duration::from_secs(2));
                }
                Err(error) => return Err(AuctionError::Dex(error)),
            }
        }
        let ending = receipt == Some(EndReceipt::Ending);
        if ending {
            // Wait for the lot to finish recording every bid accepted before the end.
            let _ = self.client.wait_for_flow_with_timeout(lot_id, Duration::from_secs(30));
        }
        Ok(ending)
    }

    /// Open/ended state and how it ended.
    pub fn lot_status(&self, lot_id: &str) -> Result<LotStatus, AuctionError> {
        let state = self.read_state(lot_id)?;
        Ok(LotStatus {
            open: state.open,
            end_reason: state.end_reason,
            ended_at_ms: state.ended_at_ms,
            bids_accepted: state.last_seq,
            high_bid_cents: state.high_bid_cents,
        })
    }

    /// One page of bids, newest first. `before_seq` None = newest page; then pass `next_before_seq`.
    pub fn list_bids(&self, lot_id: &str, before_seq: Option<u64>) -> Result<BidPage, AuctionError> {
        let state = self.read_state(lot_id)?;
        let oldest = state.oldest_retained_seq();
        let upper = before_seq.map(|b| b.saturating_sub(1)).unwrap_or(state.last_seq).min(state.last_seq);
        if upper == 0 || upper < oldest {
            return Ok(BidPage { bids: vec![], next_before_seq: None });
        }
        let lower = oldest.max(upper.saturating_sub(PAGE_SIZE - 1)).max(1);
        let first_page = (lower - 1) / PAGE_SIZE;
        let last_page = (upper - 1) / PAGE_SIZE;
        let (k1, k2) = (page_key(first_page), page_key(last_page));
        let mut all: Vec<Bid> = Vec::new();
        if first_page == last_page {
            let (p,) = self
                .client
                .get_attributes(lot_id, (&BID_PAGES.instance(&k1),))
                .map_err(map_read_error)?;
            all.extend(p.unwrap_or_default());
        } else {
            let (a, b) = self
                .client
                .get_attributes(lot_id, (&BID_PAGES.instance(&k1), &BID_PAGES.instance(&k2)))
                .map_err(map_read_error)?;
            all.extend(a.unwrap_or_default());
            all.extend(b.unwrap_or_default());
        }
        all.retain(|b| b.seq >= lower && b.seq <= upper);
        all.sort_by(|a, b| b.seq.cmp(&a.seq));
        let next = if lower > oldest { Some(lower) } else { None };
        Ok(BidPage { bids: all, next_before_seq: next })
    }

    fn read_state(&self, lot_id: &str) -> Result<LotState, AuctionError> {
        let (state,) = self.client.get_attributes(lot_id, (&LOT_STATE,)).map_err(map_read_error)?;
        state.ok_or_else(|| AuctionError::NotOpen(format!("unknown lot {lot_id}")))
    }
}

fn map_read_error(error: SdkError) -> AuctionError {
    match error {
        SdkError::FlowNotFound { .. } | SdkError::FlowNotActiveOrNotFound { .. } => {
            AuctionError::NotOpen("unknown lot".into())
        }
        other => AuctionError::Dex(other),
    }
}

fn unique_suffix() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    format!("{}-{}-{}", std::process::id(), now_ms(), COUNTER.fetch_add(1, Ordering::Relaxed))
}
