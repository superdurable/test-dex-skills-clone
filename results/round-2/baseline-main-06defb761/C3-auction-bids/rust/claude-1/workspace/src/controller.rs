//! Application boundary: every user action maps to one method here.
use std::sync::Arc;
use std::time::Duration;

use dex_sdk::{Client, FlowStatus, SdkError, SdkResult, StartFlowOptions};

use crate::flow::*;

#[derive(Clone, Debug, PartialEq)]
pub struct BidsPage {
    /// Newest first.
    pub bids: Vec<StoredBid>,
    /// `None` when there is nothing older to show.
    pub next_page: Option<u64>,
    pub total_accepted: u64,
}

#[derive(Clone, Debug, PartialEq)]
pub enum LotView {
    Open,
    Ended { note: String },
    Unsold,
}

#[derive(Debug)]
pub enum PageError {
    Sdk(SdkError),
    /// Bids kept landing between the two reads; try again.
    Busy,
}

impl From<SdkError> for PageError {
    fn from(error: SdkError) -> Self {
        PageError::Sdk(error)
    }
}

pub struct AuctionController {
    client: Arc<Client>,
}

impl AuctionController {
    pub fn new(client: Arc<Client>) -> Self {
        Self { client }
    }

    /// Open a lot. Safe to retry: the request id is derived from the lot id.
    pub fn open_lot(&self, lot_id: &str, title: &str) -> SdkResult<String> {
        let options = StartFlowOptions::new()
            .request_id(format!("open-{lot_id}"))
            .ignore_already_started(true)
            .timeout(Duration::ZERO); // a lot may stay open for years
        self.client.start_flow_with_options(
            &AuctionLotFlow::default(),
            &flow_id(lot_id),
            LotRequest { lot_id: lot_id.into(), title: title.into() },
            options,
        )
    }

    /// Never refused because of other bidders; refused only if invalid or ended.
    pub fn place_bid(&self, lot_id: &str, bidder: &str, amount_cents: i64) -> SdkResult<BidOutcome> {
        let bid = BidRequest { bidder: bidder.into(), amount_cents };
        // Reject locally too: no round trip for an invalid bid.
        let reasons = validate_bid(&bid);
        if !reasons.is_empty() {
            return Ok(BidOutcome::Refused { reasons });
        }
        match self.client.invoke_rpc(&flow_id(lot_id), PLACE_BID, bid) {
            Err(SdkError::FlowNotActiveOrNotFound { .. } | SdkError::FlowClosing { .. }) => {
                Ok(BidOutcome::LotEnded)
            }
            other => other,
        }
    }

    pub fn end_auction(&self, lot_id: &str, closing_note: &str) -> SdkResult<EndOutcome> {
        match self.client.invoke_rpc(&flow_id(lot_id), END_AUCTION, closing_note.to_string()) {
            Err(SdkError::FlowNotActiveOrNotFound { .. } | SdkError::FlowClosing { .. }) => {
                Ok(EndOutcome::AlreadyEnded)
            }
            other => other,
        }
    }

    /// Newest-first page of 50 (`page` 0 is newest). Reads committed Attributes only.
    pub fn get_bids_page(&self, lot_id: &str, page: u64) -> Result<BidsPage, PageError> {
        let id = flow_id(lot_id);
        for _ in 0..20 {
            let (stats,) = self.client.get_attributes(&id, (&HISTORY_STATS,))?;
            let recorded = stats.unwrap_or_default().recorded;
            let Some(plan) = plan_page(recorded, page) else {
                return Ok(BidsPage { bids: vec![], next_page: None, total_accepted: recorded });
            };
            let first = plan.sealed_chunks.first().copied().unwrap_or(0);
            let second = plan.sealed_chunks.get(1).copied().unwrap_or(first + 1);
            let (stats, tail, a, b) = self.client.get_attributes(
                &id,
                (
                    &HISTORY_STATS,
                    &HISTORY_TAIL,
                    &HISTORY_CHUNKS.instance(chunk_key(first)),
                    &HISTORY_CHUNKS.instance(chunk_key(second)),
                ),
            )?;
            let recorded2 = stats.unwrap_or_default().recorded;
            let Some(plan2) = plan_page(recorded2, page) else { continue };
            // Retry if bids landed in between and changed which chunks we need.
            if !plan2.sealed_chunks.iter().all(|c| *c == first || *c == second) {
                continue;
            }
            let mut pool: Vec<StoredBid> = Vec::new();
            for (index, chunk) in [(first, a), (second, b)] {
                if plan2.sealed_chunks.contains(&index) {
                    pool.extend(chunk.unwrap_or_default());
                }
            }
            pool.extend(tail.unwrap_or_default());
            let mut bids: Vec<StoredBid> = pool
                .into_iter()
                .filter(|bid| bid.sequence >= plan2.oldest && bid.sequence <= plan2.newest)
                .collect();
            bids.sort_by(|x, y| y.sequence.cmp(&x.sequence));
            bids.dedup_by_key(|bid| bid.sequence);
            return Ok(BidsPage { bids, next_page: plan2.next_page, total_accepted: recorded2 });
        }
        Err(PageError::Busy)
    }

    /// Open, or how it ended. Works for closed lots too.
    pub fn get_lot_status(&self, lot_id: &str) -> SdkResult<LotView> {
        let (state,) = self.client.get_attributes(&flow_id(lot_id), (&LOT_STATE,))?;
        Ok(match state {
            None | Some(LotState::Open) => LotView::Open,
            Some(LotState::Ended { note }) => LotView::Ended { note },
            Some(LotState::Unsold) => LotView::Unsold,
        })
    }

    /// Wait (bounded) until the lot has closed.
    pub fn wait_until_closed(&self, lot_id: &str, timeout: Duration) -> SdkResult<bool> {
        let result = self.client.wait_for_flow_with_timeout(&flow_id(lot_id), timeout)?;
        Ok(result.status() == FlowStatus::Completed)
    }
}

pub fn flow_id(lot_id: &str) -> String {
    format!("lot-{lot_id}")
}

impl std::fmt::Display for PageError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            PageError::Sdk(error) => write!(f, "{error}"),
            PageError::Busy => write!(f, "bids kept arriving; retry"),
        }
    }
}

impl std::error::Error for PageError {}
