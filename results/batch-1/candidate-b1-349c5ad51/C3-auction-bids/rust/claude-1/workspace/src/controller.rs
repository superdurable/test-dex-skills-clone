//! The application boundary: starts lots and triggers or reads every user action.
//! All Client calls block, so an async server must call them through `spawn_blocking`.

use std::sync::Arc;
use std::time::Duration;

use dex_sdk::{
    Client, IdReusePolicy, SdkError, StartFlowOptions, StepExecutionId, TimerId,
};

use crate::lot::{
    page_of, AuctionLotFlow, AwaitActivity, BidLedger, BidPage, BidReceipt, BidRequest,
    EndReceipt, LotOutcome, LotRequest, BID_CHUNKS, BID_LEDGER, CURRENT_PAGE, END_AUCTION,
    INACTIVITY_TIMER, LOT_OUTCOME, PLACE_BID,
};

/// Whether a lot is open, and how it ended.
#[derive(Clone, Debug, PartialEq)]
pub enum LotStatus {
    /// Still taking bids.
    Open,
    /// Ended, with the way it ended.
    Ended(LotOutcome),
}

/// What a reader sees of a lot.
#[derive(Clone, Debug, PartialEq)]
pub struct LotView {
    /// Open or ended.
    pub status: LotStatus,
    /// Bids accepted and recorded so far (including bids no longer retained).
    pub bids_recorded: u64,
}

/// Failures the caller can act on.
#[derive(Debug)]
pub enum ControllerError {
    /// The lot does not exist.
    LotNotFound,
    /// The page token is malformed.
    InvalidPageToken,
    /// The page is older than the retained 2,000 bids.
    PageNotFound,
    /// Dex could not be reached or failed.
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

/// Service-facing operations on auction lots.
#[derive(Clone)]
pub struct AuctionController {
    client: Arc<Client>,
}

fn lot_has_ended(error: &SdkError) -> bool {
    matches!(
        error,
        SdkError::FlowClosing { .. } | SdkError::FlowNotActiveOrNotFound { .. }
    )
}

impl AuctionController {
    /// Wraps the shared Client.
    pub fn new(client: Arc<Client>) -> Self {
        Self { client }
    }

    /// Opens a lot. Safe to repeat: the lot ID is the Flow ID and a repeat is ignored.
    /// The lot has no Flow timeout; it may stay open for years.
    pub fn start_lot(&self, lot_id: &str) -> Result<(), ControllerError> {
        self.client.start_flow_with_options(
            &AuctionLotFlow::default(),
            lot_id,
            LotRequest { lot_id: lot_id.to_string() },
            StartFlowOptions::new()
                .timeout(Duration::ZERO)
                .id_reuse_policy(IdReusePolicy::Default)
                .request_id(format!("start-lot-{lot_id}"))
                .ignore_already_started(true),
        )?;
        Ok(())
    }

    /// Places a bid. An invalid bid or a bid on an ended lot comes back as `Refused`
    /// with the reason; a valid bid is never refused because of other bidders.
    pub fn place_bid(&self, lot_id: &str, bidder: &str, amount_cents: i64) -> Result<BidReceipt, ControllerError> {
        let bid = BidRequest { bidder: bidder.to_string(), amount_cents };
        match self.client.invoke_rpc(lot_id, PLACE_BID, bid) {
            Ok(receipt) => Ok(receipt),
            Err(error) if lot_has_ended(&error) => {
                Ok(BidReceipt::Refused { reason: "this lot has ended".to_string() })
            }
            Err(error) => Err(error.into()),
        }
    }

    /// The seller ends the auction with a closing note.
    pub fn end_auction(&self, lot_id: &str, closing_note: &str) -> Result<EndReceipt, ControllerError> {
        match self.client.invoke_rpc(lot_id, END_AUCTION, closing_note.to_string()) {
            Ok(receipt) => Ok(receipt),
            Err(error) if lot_has_ended(&error) => Ok(EndReceipt::AlreadyEnded),
            Err(error) => Err(error.into()),
        }
    }

    /// Reads one page of 50 bids, newest first. `None` is the newest page; pass the
    /// returned `older_page` token to go back.
    pub fn bid_page(&self, lot_id: &str, page: Option<&str>) -> Result<BidPage, ControllerError> {
        let token = page.unwrap_or(CURRENT_PAGE);
        let well_formed = token == CURRENT_PAGE
            || (token.len() == 12 && token.bytes().all(|b| b.is_ascii_digit()));
        if !well_formed {
            return Err(ControllerError::InvalidPageToken);
        }
        let (ledger, chunk) = self
            .client
            .get_attributes(lot_id, (&BID_LEDGER, &BID_CHUNKS.instance(token)))?;
        let ledger = ledger.unwrap_or_else(BidLedger::default);
        match chunk {
            Some(chunk) => Ok(page_of(&chunk, &ledger)),
            None if token == CURRENT_PAGE => Ok(BidPage { bids: Vec::new(), older_page: None }),
            None => Err(ControllerError::PageNotFound),
        }
    }

    /// Reads whether the lot is open or ended, and how it ended.
    pub fn lot_view(&self, lot_id: &str) -> Result<LotView, ControllerError> {
        let (outcome, ledger) = self.client.get_attributes(lot_id, (&LOT_OUTCOME, &BID_LEDGER))?;
        Ok(LotView {
            status: outcome.map_or(LotStatus::Open, LotStatus::Ended),
            bids_recorded: ledger.map_or(0, |ledger| ledger.next_sequence),
        })
    }

    /// Operations and test hook: fires the pending 30 day inactivity Timer now. Every
    /// recorded batch of bids starts a new wait, so `execution_number` (1 for a lot that
    /// never got a bid) selects which wait to fire.
    pub fn skip_inactivity_timer(&self, lot_id: &str, execution_number: u32) -> Result<(), ControllerError> {
        self.client.skip_timer(
            lot_id,
            StepExecutionId::of(&AwaitActivity).execution_number(execution_number),
            TimerId::by_condition_id(INACTIVITY_TIMER),
        )?;
        Ok(())
    }
}
