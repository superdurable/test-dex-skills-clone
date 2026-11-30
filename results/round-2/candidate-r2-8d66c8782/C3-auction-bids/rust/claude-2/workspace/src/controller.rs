//! Minimal controller: the application's boundary to Dex. Every method blocks,
//! so an async server must call it through `spawn_blocking`.

use std::sync::Arc;

use dex_sdk::{Client, IdReusePolicy, SdkError, SdkResult, StartFlowOptions, StepExecutionId, TimerId};

use crate::lot_flow::{
    archive_key, AwaitActivity, Bid, BidOutcome, BidRecord, BidRejection, EndOutcome, LotEnding, LotFlow,
    LotRequest, LotState, LotStatus, BID_CHUNKS, CURRENT_CHUNK, END_AUCTION, INACTIVITY_TIMER, LOT_STATE, PAGE_SIZE,
    PLACE_BID,
};

#[derive(Debug)]
pub enum ControllerError {
    LotNotFound,
    Dex(SdkError),
}

impl From<SdkError> for ControllerError {
    fn from(error: SdkError) -> Self {
        match error {
            SdkError::FlowNotFound { .. } => ControllerError::LotNotFound,
            other => ControllerError::Dex(other),
        }
    }
}

/// One page of bids, newest first.
#[derive(Debug, Clone)]
pub struct BidPage {
    pub bids: Vec<BidRecord>,
    /// Pass back as `before` for the next older page; `None` at the oldest retained bid.
    pub older_page_token: Option<u64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct LotView {
    pub status: LotStatus,
    pub accepted_bids: u64,
}

pub struct LotController {
    client: Arc<Client>,
}

impl LotController {
    pub fn new(client: Arc<Client>) -> Self {
        Self { client }
    }

    /// Opens a lot. The lot ID is the Flow ID; opening it twice is a no-op.
    pub fn open_lot(&self, lot_id: &str) -> Result<(), ControllerError> {
        self.client.start_flow_with_options(
            &LotFlow::default(),
            lot_id,
            LotRequest { lot_id: lot_id.to_string() },
            StartFlowOptions::new()
                .request_id(format!("open-lot-{lot_id}"))
                .ignore_already_started(true)
                .id_reuse_policy(IdReusePolicy::Disallow),
        )?;
        Ok(())
    }

    /// Places a bid. A refused bid comes back as `Rejected` with the reason.
    pub fn place_bid(&self, lot_id: &str, bidder: &str, amount_cents: i64) -> Result<BidOutcome, ControllerError> {
        let bid = Bid { bidder: bidder.to_string(), amount_cents };
        match self.client.invoke_rpc(lot_id, PLACE_BID, bid) {
            Ok(outcome) => Ok(outcome),
            Err(SdkError::FlowNotActiveOrNotFound { .. }) | Err(SdkError::FlowClosing { .. }) => {
                // Closed or missing: closed Flows stay readable, a missing one is not found.
                self.lot_view(lot_id)?;
                Ok(BidOutcome::Rejected(BidRejection::AuctionEnded))
            }
            Err(other) => Err(other.into()),
        }
    }

    /// Seller ends the auction with a closing note.
    pub fn end_auction(&self, lot_id: &str, closing_note: &str) -> Result<EndOutcome, ControllerError> {
        match self.client.invoke_rpc(lot_id, END_AUCTION, closing_note.to_string()) {
            Ok(outcome) => Ok(outcome),
            Err(SdkError::FlowNotActiveOrNotFound { .. }) | Err(SdkError::FlowClosing { .. }) => {
                self.lot_view(lot_id)?;
                Ok(EndOutcome::AlreadyEnded)
            }
            Err(other) => Err(other.into()),
        }
    }

    /// Open or ended, how it ended, and the number of bids recorded so far.
    pub fn lot_view(&self, lot_id: &str) -> Result<LotView, ControllerError> {
        let (state,) = self.client.get_attributes(lot_id, (&LOT_STATE,))?;
        let state = state.unwrap_or(LotState { status: LotStatus::Open, next_sequence: 1, oldest_chunk: 0 });
        Ok(LotView { status: state.status, accepted_bids: state.next_sequence - 1 })
    }

    /// Reads one page of up to 50 bids, newest first. `before` is `None` for the
    /// newest page, otherwise the `older_page_token` of the previous page.
    pub fn bids_page(&self, lot_id: &str, before: Option<u64>) -> Result<BidPage, ControllerError> {
        let (state,) = self.client.get_attributes(lot_id, (&LOT_STATE,))?;
        let Some(state) = state else {
            return Ok(BidPage { bids: vec![], older_page_token: None });
        };
        let before = before.unwrap_or(state.next_sequence).min(state.next_sequence);
        if before <= 1 {
            return Ok(BidPage { bids: vec![], older_page_token: None });
        }
        let high = before - 1;
        let low = high.saturating_sub(PAGE_SIZE - 1).max(1);
        let (low_chunk, high_chunk) = ((low - 1) / PAGE_SIZE, (high - 1) / PAGE_SIZE);

        // One request returns one consistent commit. A chunk may have moved from
        // "current" to its archive key meanwhile, so read both and decide by the
        // state in the same snapshot. Archived chunks are immutable.
        let mut chunks: Vec<(u64, Option<Vec<BidRecord>>)> = Vec::new();
        let snapshot = if low_chunk == high_chunk {
            let (s, current, archived) = self.client.get_attributes(
                lot_id,
                (&LOT_STATE, &BID_CHUNKS.instance(CURRENT_CHUNK), &BID_CHUNKS.instance(archive_key(low_chunk))),
            )?;
            chunks.push((low_chunk, None));
            (s, current, archived, None)
        } else {
            let (s, current, a, b) = self.client.get_attributes(
                lot_id,
                (
                    &LOT_STATE,
                    &BID_CHUNKS.instance(CURRENT_CHUNK),
                    &BID_CHUNKS.instance(archive_key(low_chunk)),
                    &BID_CHUNKS.instance(archive_key(high_chunk)),
                ),
            )?;
            chunks.push((low_chunk, None));
            chunks.push((high_chunk, None));
            (s, current, a, Some(b))
        };
        let (snap_state, current, first, second) = snapshot;
        let snap_state = snap_state.unwrap_or(state);
        let current_chunk = (snap_state.next_sequence - 1) / PAGE_SIZE;
        let oldest_sequence = snap_state.oldest_chunk * PAGE_SIZE + 1;
        let pick = |chunk: u64, archived: Option<Vec<BidRecord>>| {
            if chunk == current_chunk { current.clone() } else { archived }
        };
        let mut available: Vec<BidRecord> = Vec::new();
        available.extend(pick(low_chunk, first).unwrap_or_default());
        if let Some(second) = second {
            available.extend(pick(high_chunk, second).unwrap_or_default());
        }
        let mut bids: Vec<BidRecord> = available
            .into_iter()
            .filter(|bid| bid.sequence >= low.max(oldest_sequence) && bid.sequence <= high)
            .collect();
        bids.sort_by(|a, b| b.sequence.cmp(&a.sequence));
        let older_page_token = (low > oldest_sequence).then_some(low);
        Ok(BidPage { bids, older_page_token })
    }

    /// Test and demo hook: fires the lot's pending 30-day Timer early through the
    /// Client, keeping the real business duration in the Flow.
    /// `wait_number` is the one-based execution of the waiting Step (1 for a lot without
    /// bids; each recorded batch of bids starts the next execution).
    pub fn skip_inactivity_timer(&self, lot_id: &str, wait_number: u32) -> SdkResult<()> {
        self.client.skip_timer(
            lot_id,
            StepExecutionId::of(&AwaitActivity).execution_number(wait_number),
            TimerId::by_condition_id(INACTIVITY_TIMER),
        )
    }
}

/// Describes how a lot ended for display.
pub fn describe_ending(ending: &LotEnding) -> String {
    match ending {
        LotEnding::ClosedBySeller { note } => format!("closed by the seller: {note}"),
        LotEnding::Unsold => "ended unsold after 30 days without bids".to_string(),
    }
}
