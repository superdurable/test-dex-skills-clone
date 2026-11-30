//! Minimal controller: starts the lot, triggers every user action and reads state.
//! Every `Client` call blocks, so call this from plain threads (or `spawn_blocking`).

use std::sync::Arc;

use dex_sdk::*;
use serde::Serialize;

use super::flow::*;

#[derive(Debug, Serialize)]
pub struct LotView {
    /// "open", "ended" (seller) or "unsold" (30 days without a bid).
    pub state: String,
    pub title: String,
    pub closing_note: Option<String>,
    pub total_bids_recorded: u64,
}

#[derive(Debug, Serialize)]
pub struct BidsPage {
    /// Newest first, at most 50.
    pub bids: Vec<StoredBid>,
    /// Pass back as `before` to read the next older page; `None` = no older bids kept.
    pub older_cursor: Option<u64>,
}

#[derive(Debug)]
pub enum BidError {
    /// Invalid bid, refused right away with the reason.
    Refused(String),
    /// The lot is no longer open (or does not exist).
    AuctionNotOpen,
    Dex(#[allow(dead_code)] SdkError),
}

pub struct AuctionController {
    client: Arc<Client>,
}

impl AuctionController {
    pub fn new(client: Arc<Client>) -> Self {
        Self { client }
    }

    /// Starts the lot. Idempotent: restarting the same lot ID is a no-op.
    pub fn open_lot(&self, lot_id: &str, title: &str) -> SdkResult<()> {
        let request = LotRequest { lot_id: lot_id.to_string(), title: title.to_string() };
        self.client.start_flow_with_options(
            &LotAuctionFlow::default(),
            lot_id,
            request,
            StartFlowOptions::new()
                .request_id(format!("open-{lot_id}"))
                .ignore_already_started(true),
        )?;
        Ok(())
    }

    pub fn place_bid(&self, lot_id: &str, bidder: &str, amount_cents: i64) -> Result<(), BidError> {
        let bid = Bid { bidder: bidder.to_string(), amount_cents };
        match self.client.invoke_rpc(lot_id, PLACE_BID, bid) {
            Ok(BidOutcome::Accepted) => Ok(()),
            Ok(BidOutcome::Refused { reason }) => Err(BidError::Refused(reason)),
            Err(SdkError::FlowClosing { .. })
            | Err(SdkError::FlowNotFound { .. })
            | Err(SdkError::FlowNotActiveOrNotFound { .. }) => Err(BidError::AuctionNotOpen),
            Err(error) => Err(BidError::Dex(error)),
        }
    }

    /// Seller ends the auction. Bids accepted before this call still count.
    pub fn end_auction(&self, lot_id: &str, closing_note: &str) -> SdkResult<()> {
        self.client.invoke_rpc(lot_id, END_AUCTION, EndNote { note: closing_note.to_string() })
    }

    /// Open / ended status and how it ended. Works on a closed lot too.
    pub fn get_lot(&self, lot_id: &str) -> SdkResult<Option<LotView>> {
        let (status, ledger) = self.client.get_attributes(lot_id, (&LOT_STATUS, &LEDGER))?;
        Ok(status.map(|status| LotView {
            state: match status.state {
                LotState::Open => "open",
                LotState::Ended => "ended",
                LotState::Unsold => "unsold",
            }
            .to_string(),
            title: status.title,
            closing_note: status.closing_note,
            total_bids_recorded: ledger.unwrap_or_default().next_sequence,
        }))
    }

    /// Newest-first page of 50. `before = None` starts at the newest bid; pass the
    /// previous page's `older_cursor` to go back. A cursor keeps its position while
    /// new bids arrive.
    pub fn get_bids_page(&self, lot_id: &str, before: Option<u64>) -> SdkResult<BidsPage> {
        for _ in 0..5 {
            let (ledger,) = self.client.get_attributes(lot_id, (&LEDGER,))?;
            let ledger = ledger.unwrap_or_default();
            let oldest_sequence = ledger.oldest_retained_chunk * PAGE_SIZE;
            let high = before.unwrap_or(ledger.next_sequence).min(ledger.next_sequence);
            let low = high.saturating_sub(PAGE_SIZE).max(oldest_sequence);
            if high <= low {
                return Ok(BidsPage { bids: vec![], older_cursor: None });
            }
            let current_index = ledger.next_sequence / PAGE_SIZE;
            let key_of = |index: u64| {
                if index == current_index { "current".to_string() } else { archive_key(index) }
            };
            let first = low / PAGE_SIZE;
            let last = (high - 1) / PAGE_SIZE;
            let (key_a, key_b) = (key_of(first), key_of(last));
            // get_attributes rejects duplicate reads; the filler read is ignored below.
            let key_b = if key_b == key_a {
                if key_a == "current" { archive_key(0) } else { "current".to_string() }
            } else {
                key_b
            };
            // One request = one committed snapshot; re-plan if the ledger moved meanwhile.
            let (snapshot, chunk_a, chunk_b) = self.client.get_attributes(
                lot_id,
                (&LEDGER, &BID_CHUNKS.instance(key_a), &BID_CHUNKS.instance(key_b)),
            )?;
            if snapshot.unwrap_or_default() != ledger {
                continue;
            }
            let mut bids: Vec<StoredBid> = chunk_a
                .into_iter()
                .chain(if last != first { chunk_b } else { None })
                .flat_map(|chunk| chunk.bids)
                .filter(|bid| bid.sequence >= low && bid.sequence < high)
                .collect();
            bids.sort_by(|a, b| b.sequence.cmp(&a.sequence));
            return Ok(BidsPage {
                bids,
                older_cursor: if low > oldest_sequence { Some(low) } else { None },
            });
        }
        Err(SdkError::InvalidArgument { message: "bid ledger kept changing; retry".to_string() })
    }

    /// Demo/ops hook: fires the first 30-day wait early (only the lot's first wait,
    /// i.e. a lot nobody has bid on). Business code never calls this.
    pub fn skip_first_inactivity_wait(&self, lot_id: &str) -> SdkResult<()> {
        self.client.skip_timer(
            lot_id,
            StepExecutionId::of(&AwaitBids),
            TimerId::by_condition_id(INACTIVITY_TIMER),
        )
    }
}
