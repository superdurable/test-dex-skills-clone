//! Minimal controller: starts a lot, triggers every user action, and reads state.
//! Every method blocks; call from a plain thread or `spawn_blocking`.

use std::sync::Arc;

use dex_sdk::{
    Client, FlowStatus, IdReusePolicy, SdkError, StartFlowOptions, StepExecutionId, TimerId,
    WaitForStepCompletionOptions,
};

use crate::lot::{
    archive_key, AuctionLotFlow, AwaitBids, Bid, BidReceipt, BidRequest, EndOutcome, EndRequest,
    LotRequest, LotStatus, OpenLot, BID_CHUNKS, BID_LEDGER, CHUNK_SIZE, CURRENT_CHUNK, END_AUCTION,
    LOT_STATUS, PLACE_BID, UNSOLD_TIMER_ID,
};

/// Page size for reading bids.
pub const PAGE_SIZE: u64 = 50;

#[derive(Debug)]
pub enum LotError {
    /// The lot is not open: it ended, or it does not exist.
    NotOpen,
    Dex(SdkError),
}

impl From<SdkError> for LotError {
    fn from(error: SdkError) -> Self {
        match error {
            SdkError::FlowNotActiveOrNotFound { .. } | SdkError::FlowNotFound { .. } => LotError::NotOpen,
            other => LotError::Dex(other),
        }
    }
}

impl std::fmt::Display for LotError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            LotError::NotOpen => write!(f, "the lot is not open"),
            LotError::Dex(error) => write!(f, "{error}"),
        }
    }
}

impl std::error::Error for LotError {}

/// How the lot looks to a reader.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LotView {
    Open,
    Ended { outcome: EndOutcome, closing_note: Option<String> },
}

#[derive(Clone, Debug)]
pub struct BidPage {
    /// Newest first.
    pub bids: Vec<Bid>,
    /// Pass as `before_sequence` to get the next older page; `None` at the oldest kept bid.
    pub older_cursor: Option<u64>,
}

pub struct LotController {
    client: Arc<Client>,
}

fn flow_id(lot_id: &str) -> String {
    format!("lot-{lot_id}")
}

impl LotController {
    pub fn new(client: Arc<Client>) -> Self {
        Self { client }
    }

    /// Starts the lot. Repeating the call for the same lot is harmless.
    pub fn open_lot(&self, lot_id: &str, title: &str) -> Result<(), LotError> {
        let id = flow_id(lot_id);
        self.client.start_flow_with_options(
            &AuctionLotFlow::default(),
            &id,
            LotRequest { lot_id: lot_id.to_string(), title: title.to_string() },
            StartFlowOptions::new()
                .request_id(format!("open-lot-{lot_id}"))
                .ignore_already_started(true)
                .id_reuse_policy(IdReusePolicy::Disallow),
        )?;
        self.client.wait_for_step_completion(
            &id,
            StepExecutionId::of(&OpenLot),
            WaitForStepCompletionOptions::new(),
        )?;
        Ok(())
    }

    /// Places a bid. An invalid bid comes back as `accepted: false` with the reason.
    pub fn place_bid(&self, lot_id: &str, bidder: &str, amount_cents: i64) -> Result<BidReceipt, LotError> {
        let bid = BidRequest { bidder: bidder.to_string(), amount_cents };
        Ok(self.client.invoke_rpc(&flow_id(lot_id), PLACE_BID, bid)?)
    }

    /// The seller ends the auction with a closing note.
    pub fn end_auction(&self, lot_id: &str, closing_note: &str) -> Result<(), LotError> {
        let request = EndRequest { closing_note: closing_note.to_string() };
        Ok(self.client.invoke_rpc(&flow_id(lot_id), END_AUCTION, request)?)
    }

    /// Open or ended, and how it ended.
    pub fn lot_view(&self, lot_id: &str) -> Result<LotView, LotError> {
        let (status,) = self.client.get_attributes(&flow_id(lot_id), (&LOT_STATUS,))?;
        Ok(match status {
            Some(LotStatus::Ended { outcome, closing_note }) => LotView::Ended { outcome, closing_note },
            _ => LotView::Open,
        })
    }

    /// Total bids accepted and recorded so far (not only the retained ones).
    pub fn recorded_bid_count(&self, lot_id: &str) -> Result<u64, LotError> {
        let (ledger,) = self.client.get_attributes(&flow_id(lot_id), (&BID_LEDGER,))?;
        Ok(ledger.map_or(0, |ledger| ledger.next_sequence))
    }

    /// One page of bids, newest first. `before_sequence` is the cursor from the previous page.
    pub fn bid_page(&self, lot_id: &str, before_sequence: Option<u64>) -> Result<BidPage, LotError> {
        let id = flow_id(lot_id);
        let (ledger, current) =
            self.client.get_attributes(&id, (&BID_LEDGER, &BID_CHUNKS.instance(CURRENT_CHUNK)))?;
        let ledger = ledger.unwrap_or_default();
        let current = current.unwrap_or_default();
        let current_start = ledger.next_sequence - current.len() as u64;
        // Oldest sequence still kept: the oldest archived chunk, or `current` if nothing is archived.
        let oldest_kept = if current_start == 0 { 0 } else { ledger.oldest_retained_start };

        let upper = before_sequence.unwrap_or(ledger.next_sequence).min(ledger.next_sequence);
        let lower = upper.saturating_sub(PAGE_SIZE).max(oldest_kept);
        let mut bids: Vec<Bid> = Vec::new();
        if lower < upper {
            // Chunks are aligned to CHUNK_SIZE, so the range touches at most two archived chunks.
            let first_chunk = lower / CHUNK_SIZE * CHUNK_SIZE;
            let last_chunk = (upper - 1) / CHUNK_SIZE * CHUNK_SIZE;
            let mut starts: Vec<u64> =
                [first_chunk, last_chunk].into_iter().filter(|start| *start < current_start).collect();
            starts.dedup();
            let mut found: Vec<Bid> = Vec::new();
            match starts.as_slice() {
                [a] => {
                    let (c,) = self.client.get_attributes(&id, (&BID_CHUNKS.instance(archive_key(*a)),))?;
                    found.extend(c.unwrap_or_default());
                }
                [a, b] => {
                    let (c1, c2) = self.client.get_attributes(
                        &id,
                        (&BID_CHUNKS.instance(archive_key(*a)), &BID_CHUNKS.instance(archive_key(*b))),
                    )?;
                    found.extend(c1.unwrap_or_default());
                    found.extend(c2.unwrap_or_default());
                }
                _ => {}
            }
            found.extend(current);
            bids = found.into_iter().filter(|bid| bid.sequence >= lower && bid.sequence < upper).collect();
            bids.sort_by(|a, b| b.sequence.cmp(&a.sequence));
        }
        let older_cursor = if lower > oldest_kept { Some(lower) } else { None };
        Ok(BidPage { bids, older_cursor })
    }

    /// True while the lot's Flow is still running.
    pub fn is_running(&self, lot_id: &str) -> Result<bool, LotError> {
        Ok(self.client.describe_flow(&flow_id(lot_id))?.status == FlowStatus::Running)
    }

    /// Demo/test hook: fires the 30-day unsold Timer now. The business duration is unchanged.
    /// Retries briefly because the Timer is pending only once the Step's wait is registered.
    pub fn skip_unsold_timer(&self, lot_id: &str) -> Result<(), LotError> {
        let mut attempts = 0;
        loop {
            let result = self.client.skip_timer(
                &flow_id(lot_id),
                StepExecutionId::of(&AwaitBids),
                TimerId::by_condition_id(UNSOLD_TIMER_ID),
            );
            match result {
                Ok(()) => return Ok(()),
                Err(_) if attempts < 50 => {
                    attempts += 1;
                    std::thread::sleep(std::time::Duration::from_millis(200));
                }
                Err(error) => return Err(error.into()),
            }
        }
    }
}
