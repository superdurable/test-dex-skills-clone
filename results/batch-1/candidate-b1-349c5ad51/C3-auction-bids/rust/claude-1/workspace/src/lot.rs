//! One auction lot as one durable Flow. The Flow ID is the lot ID.
//!
//! * `PlaceBid` validates and publishes to a Channel. It takes no lock, so
//!   simultaneous bidders never conflict and an accepted bid is durable.
//! * `AwaitActivity` is the only writer of the bid history. It consumes bids in
//!   acceptance order, appends them to a sequentially chunked AttributeMap
//!   (50 bids per chunk, about 2,000 bids retained) and loops back, which
//!   restarts the 30 day inactivity Timer.
//! * `EndAuction` publishes the seller's closing note. A fired Timer ends the
//!   lot as unsold. Either way the Flow first drains bids that were already
//!   accepted, then completes.

use std::sync::LazyLock;
use std::time::Duration;

use dex_sdk::{
    Attribute, AttributeMap, Channel, Context, Flow, HandlerResult, PersistenceSchema, Rpc,
    RpcList, RpcResult, Step, StepDecision, StepList, StepMovement, StepOptions, Timer, Wait,
};
use serde::{Deserialize, Serialize};

/// Bids per page, and per stored chunk, so one page is one chunk read.
pub const BIDS_PER_PAGE: u64 = 50;
/// Newest bids that are always retained. Older chunks are deleted.
pub const RETAINED_BIDS: u64 = 2_000;
/// Idle time after which a lot ends unsold. Every bid restarts it.
pub const INACTIVITY_WINDOW: Duration = Duration::from_secs(30 * 24 * 60 * 60);
/// Condition ID of the inactivity Timer.
pub const INACTIVITY_TIMER: &str = "inactivity";
/// Most bids one Step execution appends.
const MAX_BIDS_PER_BATCH: usize = 500;
/// Token of the newest, still growing chunk.
pub const CURRENT_PAGE: &str = "current";

/// Start input: which lot this Flow runs.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct LotRequest {
    /// Lot ID, equal to the Flow ID.
    pub lot_id: String,
}

/// A bid as sent by a bidder. The amount is in US cents (100 = $1.00).
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct BidRequest {
    /// Who bids.
    pub bidder: String,
    /// Amount in US cents; must be positive.
    pub amount_cents: i64,
}

/// An accepted bid, numbered in acceptance order from 0.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct Bid {
    /// Position in acceptance order.
    pub sequence: u64,
    /// Who bid.
    pub bidder: String,
    /// Amount in US cents.
    pub amount_cents: i64,
}

/// Answer to `PlaceBid`.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub enum BidReceipt {
    /// The bid is durably accepted and will be recorded in order.
    Accepted,
    /// The bid was refused right away, with the reason for the bidder.
    Refused {
        /// Why.
        reason: String,
    },
}

/// Answer to `EndAuction`.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub enum EndReceipt {
    /// The end request is durably accepted.
    Accepted,
    /// The lot had already ended.
    AlreadyEnded,
}

/// How a lot ended.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub enum LotOutcome {
    /// The seller ended it.
    EndedBySeller {
        /// The seller's closing note.
        closing_note: String,
    },
    /// Nobody bid for 30 days.
    Unsold,
}

/// Bookkeeping for the bid history.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct BidLedger {
    /// Sequence number the next accepted bid gets; equals the bids accepted so far.
    pub next_sequence: u64,
    /// First sequence of the oldest chunk still stored.
    pub oldest_retained_sequence: u64,
}

/// Up to 50 consecutive bids.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct BidChunk {
    /// Sequence of the first bid in this chunk.
    pub first_sequence: u64,
    /// Bids in acceptance order.
    pub bids: Vec<Bid>,
}

/// Archived chunk key for the chunk that starts at `first_sequence`.
pub fn chunk_key(first_sequence: u64) -> String {
    format!("{first_sequence:012}")
}

/// One page of bids, newest first.
#[derive(Clone, Debug, PartialEq)]
pub struct BidPage {
    /// At most 50 bids, newest first.
    pub bids: Vec<Bid>,
    /// Token of the next older page, if any bids remain retained.
    pub older_page: Option<String>,
}

/// Turns a stored chunk into a page. `ledger` bounds how far back pages exist.
pub fn page_of(chunk: &BidChunk, ledger: &BidLedger) -> BidPage {
    let mut bids = chunk.bids.clone();
    bids.reverse();
    let older = chunk
        .first_sequence
        .checked_sub(BIDS_PER_PAGE)
        .filter(|first| *first >= ledger.oldest_retained_sequence)
        .map(chunk_key);
    BidPage { bids, older_page: older }
}

/// Newest-first bid history, in chunks of 50.
pub static BID_CHUNKS: LazyLock<AttributeMap<BidChunk>> =
    LazyLock::new(|| AttributeMap::new("bid-chunks"));
/// Bid history bookkeeping.
pub static BID_LEDGER: LazyLock<Attribute<BidLedger>> =
    LazyLock::new(|| Attribute::new("bid-ledger"));
/// Present once the lot has ended; absent while it is open.
pub static LOT_OUTCOME: LazyLock<Attribute<LotOutcome>> =
    LazyLock::new(|| Attribute::new("lot-outcome"));
/// Accepted bids not yet recorded.
pub static INCOMING_BIDS: LazyLock<Channel<BidRequest>> =
    LazyLock::new(|| Channel::new("incoming-bids"));
/// Seller end requests, carrying the closing note.
pub static END_REQUESTS: LazyLock<Channel<String>> =
    LazyLock::new(|| Channel::new("end-requests"));

/// Place a bid.
pub const PLACE_BID: Rpc<BidRequest, BidReceipt> = Rpc::new("PlaceBid");
/// End the auction with a closing note.
pub const END_AUCTION: Rpc<String, EndReceipt> = Rpc::new("EndAuction");

/// The auction lot Flow.
#[derive(Default)]
pub struct AuctionLotFlow {
    open_lot: OpenLot,
    await_activity: AwaitActivity,
    record_final_bids: RecordFinalBids,
}

impl Flow for AuctionLotFlow {
    type StartInput = LotRequest;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.open_lot)
            .and(&self.await_activity)
            .and(&self.record_final_bids)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&BID_LEDGER)
            .attribute(&LOT_OUTCOME)
            .attribute_map(&BID_CHUNKS)
            .channel(&INCOMING_BIDS)
            .channel(&END_REQUESTS)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .function(PLACE_BID, Self::place_bid)
            .function(END_AUCTION, Self::end_auction)
    }
}

impl AuctionLotFlow {
    fn place_bid(&self, context: &mut Context, bid: BidRequest) -> HandlerResult<RpcResult<BidReceipt>> {
        if bid.bidder.trim().is_empty() {
            return refuse("a bid needs a bidder");
        }
        if bid.amount_cents <= 0 {
            return refuse("the bid amount must be more than $0.00");
        }
        if LOT_OUTCOME.get(context)?.is_some() {
            return refuse("this lot has ended");
        }
        INCOMING_BIDS.publish(context, bid)?;
        Ok(RpcResult::new(BidReceipt::Accepted))
    }

    fn end_auction(&self, context: &mut Context, closing_note: String) -> HandlerResult<RpcResult<EndReceipt>> {
        if LOT_OUTCOME.get(context)?.is_some() {
            return Ok(RpcResult::new(EndReceipt::AlreadyEnded));
        }
        END_REQUESTS.publish(context, closing_note)?;
        Ok(RpcResult::new(EndReceipt::Accepted))
    }
}

fn refuse(reason: &str) -> HandlerResult<RpcResult<BidReceipt>> {
    Ok(RpcResult::new(BidReceipt::Refused { reason: reason.to_string() }))
}

/// Appends bids in order to the newest chunk, rolling and pruning chunks.
fn record_bids(context: &mut Context, requests: Vec<BidRequest>) -> HandlerResult<()> {
    let mut ledger = BID_LEDGER.get(context)?.unwrap_or_default();
    let mut current = BID_CHUNKS
        .get(context, CURRENT_PAGE)?
        .unwrap_or(BidChunk { first_sequence: ledger.next_sequence, bids: Vec::new() });
    for request in requests {
        if current.bids.len() as u64 == BIDS_PER_PAGE {
            let next_first = current.first_sequence + BIDS_PER_PAGE;
            BID_CHUNKS.set(context, &chunk_key(current.first_sequence), current)?;
            current = BidChunk { first_sequence: next_first, bids: Vec::new() };
            // Keep the 2,000 bids before the current chunk; the chunk that just fell out goes.
            if let Some(expired) = next_first.checked_sub(RETAINED_BIDS + BIDS_PER_PAGE) {
                BID_CHUNKS.delete(context, &chunk_key(expired))?;
            }
            ledger.oldest_retained_sequence = next_first.saturating_sub(RETAINED_BIDS);
        }
        current.bids.push(Bid {
            sequence: ledger.next_sequence,
            bidder: request.bidder,
            amount_cents: request.amount_cents,
        });
        ledger.next_sequence += 1;
    }
    BID_CHUNKS.set(context, CURRENT_PAGE, current)?;
    BID_LEDGER.set(context, ledger)
}

// dex:group group-id:bidding group-label:"Bidding"
// dex:explanation text:"Open the lot for bids."
#[derive(Default)]
struct OpenLot;

impl Step for OpenLot {
    type Input = LotRequest;

    fn execute(&self, _context: &mut Context, lot: Self::Input) -> HandlerResult<StepDecision> {
        Ok(StepDecision::go_to(&AwaitActivity, lot))
    }
}

// dex:group group-id:bidding group-label:"Bidding"
// dex:explanation text:"Record accepted bids in order, or end the lot on the seller's request or after 30 days without bids."
#[derive(Default)]
pub struct AwaitActivity;

impl Step for AwaitActivity {
    type Input = LotRequest;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_load_attribute_map_instance(BID_CHUNKS.load(CURRENT_PAGE))
            .execute_load_channel(&INCOMING_BIDS)
    }

    fn wait_for(&self, _context: &mut Context, _lot: Self::Input) -> HandlerResult<Wait> {
        // Bids are declared first: when several are ready, accepted bids win and are recorded first.
        Ok(Wait::any_of([
            INCOMING_BIDS.range(Some(1), Some(MAX_BIDS_PER_BATCH)),
            END_REQUESTS.for_one(),
            Timer::by_duration(INACTIVITY_WINDOW).with_id(INACTIVITY_TIMER),
        ]))
    }

    fn execute(&self, context: &mut Context, lot: Self::Input) -> HandlerResult<StepDecision> {
        let bids = INCOMING_BIDS.condition_results(context)?;
        if !bids.is_empty() {
            record_bids(context, bids)?;
            return Ok(StepDecision::go_to(&AwaitActivity, lot));
        }
        let outcome = match END_REQUESTS.condition_results(context)?.into_iter().next() {
            Some(closing_note) => LotOutcome::EndedBySeller { closing_note },
            None => LotOutcome::Unsold,
        };
        LOT_OUTCOME.set(context, outcome.clone())?;
        // Bids accepted before the end still count: if any arrived meanwhile, record them first.
        Ok(StepDecision::force_complete_if_channels_empty(
            outcome.clone(),
            StepMovement::to(&RecordFinalBids, outcome),
            [INCOMING_BIDS.when_empty()],
        ))
    }
}

// dex:group group-id:closing group-label:"Closing"
// dex:explanation text:"Record the bids accepted before the lot ended, then complete the Flow."
#[derive(Default)]
struct RecordFinalBids;

impl Step for RecordFinalBids {
    type Input = LotOutcome;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_load_attribute_map_instance(BID_CHUNKS.load(CURRENT_PAGE))
            .execute_load_channel(&INCOMING_BIDS)
    }

    fn wait_for(&self, _context: &mut Context, _outcome: Self::Input) -> HandlerResult<Wait> {
        Ok(Wait::until(INCOMING_BIDS.range(Some(1), Some(MAX_BIDS_PER_BATCH))))
    }

    fn execute(&self, context: &mut Context, outcome: Self::Input) -> HandlerResult<StepDecision> {
        let bids = INCOMING_BIDS.condition_results(context)?;
        record_bids(context, bids)?;
        Ok(StepDecision::force_complete_if_channels_empty(
            outcome.clone(),
            StepMovement::to(&RecordFinalBids, outcome),
            [INCOMING_BIDS.when_empty()],
        ))
    }
}
