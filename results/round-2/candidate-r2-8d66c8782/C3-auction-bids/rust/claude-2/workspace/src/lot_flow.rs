//! The auction lot Flow: one durable run per lot.
//!
//! Lifecycle: `OpenLot` -> `AwaitActivity` (loops on itself) -> completes.
//! * `PlaceBid` validates and publishes to a Channel, so concurrent bidders never
//!   contend on a lock. `AwaitActivity` is the only writer of lot state and bids.
//! * Every batch of bids restarts the 30-day inactivity Timer (a fresh wait).
//! * Bids live in a sequentially chunked AttributeMap (50 bids per chunk, the
//!   page size). Only the newest 2,000+ bids are retained.

use std::sync::LazyLock;
use std::time::Duration;

use dex_sdk::{
    Attribute, AttributeMap, Channel, Context, Flow, HandlerResult, PersistenceSchema, Rpc,
    RpcList, RpcResult, Step, StepDecision, StepList, StepMovement, StepOptions, Timer, Wait,
};
use serde::{Deserialize, Serialize};

/// Bids per chunk, which is also the page size readers see.
pub const PAGE_SIZE: u64 = 50;
/// Archived chunks kept besides the mutable current chunk (40 * 50 = 2,000 bids).
pub const RETAINED_ARCHIVED_CHUNKS: u64 = 40;
/// Business deadline: days without a bid before the lot ends unsold.
pub const INACTIVITY_DAYS: u64 = 30;
pub const INACTIVITY_TIMER: &str = "inactivity-window";
pub const CURRENT_CHUNK: &str = "current";

/// A bid as a bidder submits it. The amount is in US cents (`$12.50` is `1250`).
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct Bid {
    pub bidder: String,
    pub amount_cents: i64,
}

/// An accepted bid with its position in acceptance order (starting at 1).
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct BidRecord {
    pub sequence: u64,
    pub bidder: String,
    pub amount_cents: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub enum BidRejection {
    MissingBidder,
    AmountNotPositive,
    AuctionEnded,
}

impl BidRejection {
    pub fn reason(&self) -> &'static str {
        match self {
            BidRejection::MissingBidder => "a bid needs a bidder",
            BidRejection::AmountNotPositive => "the bid amount must be positive",
            BidRejection::AuctionEnded => "the auction has ended",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub enum BidOutcome {
    Accepted,
    Rejected(BidRejection),
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub enum EndOutcome {
    Accepted,
    AlreadyEnded,
}

/// How the lot ended.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub enum LotEnding {
    /// The seller ended the auction with a closing note.
    ClosedBySeller { note: String },
    /// Nobody bid for 30 days.
    Unsold,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub enum LotStatus {
    Open,
    Ended(LotEnding),
}

/// Durable lot state. `AwaitActivity` is its only writer.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct LotState {
    pub status: LotStatus,
    /// Sequence number the next accepted bid receives.
    pub next_sequence: u64,
    /// Oldest archived chunk index still retained.
    pub oldest_chunk: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct LotRequest {
    pub lot_id: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct AwaitInput {
    /// Set once the lot is ending but queued bids still need recording.
    pub ending: Option<LotEnding>,
}

pub static LOT_STATE: LazyLock<Attribute<LotState>> =
    LazyLock::new(|| Attribute::new("lot-state"));
pub static BID_CHUNKS: LazyLock<AttributeMap<Vec<BidRecord>>> =
    LazyLock::new(|| AttributeMap::new("bid-chunks"));
pub static INCOMING_BIDS: LazyLock<Channel<Bid>> = LazyLock::new(|| Channel::new("incoming-bids"));
pub static CLOSING_NOTES: LazyLock<Channel<String>> =
    LazyLock::new(|| Channel::new("closing-notes"));

pub const PLACE_BID: Rpc<Bid, BidOutcome> = Rpc::new("PlaceBid");
pub const END_AUCTION: Rpc<String, EndOutcome> = Rpc::new("EndAuction");

/// Chunk key of an archived chunk; fixed-width so keys sort.
pub fn archive_key(chunk: u64) -> String {
    format!("{chunk:012}")
}

#[derive(Default)]
pub struct LotFlow {
    open_lot: OpenLot,
    await_activity: AwaitActivity,
}

impl Flow for LotFlow {
    type StartInput = LotRequest;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.open_lot).and(&self.await_activity)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&LOT_STATE)
            .attribute_map(&BID_CHUNKS)
            .channel(&INCOMING_BIDS)
            .channel(&CLOSING_NOTES)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .function(PLACE_BID, Self::place_bid)
            .function(END_AUCTION, Self::end_auction)
    }
}

impl LotFlow {
    /// Validates and queues a bid. Refusals carry the reason; nothing else is written.
    fn place_bid(&self, context: &mut Context, bid: Bid) -> HandlerResult<RpcResult<BidOutcome>> {
        if bid.bidder.trim().is_empty() {
            return Ok(RpcResult::new(BidOutcome::Rejected(BidRejection::MissingBidder)));
        }
        if bid.amount_cents <= 0 {
            return Ok(RpcResult::new(BidOutcome::Rejected(BidRejection::AmountNotPositive)));
        }
        if let Some(state) = LOT_STATE.get(context)? {
            if state.status != LotStatus::Open {
                return Ok(RpcResult::new(BidOutcome::Rejected(BidRejection::AuctionEnded)));
            }
        }
        INCOMING_BIDS.publish(context, bid)?;
        Ok(RpcResult::new(BidOutcome::Accepted))
    }

    fn end_auction(&self, context: &mut Context, note: String) -> HandlerResult<RpcResult<EndOutcome>> {
        if let Some(state) = LOT_STATE.get(context)? {
            if state.status != LotStatus::Open {
                return Ok(RpcResult::new(EndOutcome::AlreadyEnded));
            }
        }
        CLOSING_NOTES.publish(context, note)?;
        Ok(RpcResult::new(EndOutcome::Accepted))
    }
}

// dex:group group-id:lifecycle group-label:"Lot lifecycle"
// dex:explanation text:"Open the lot for bidding and compute its initial state."
#[derive(Default)]
struct OpenLot;

impl Step for OpenLot {
    type Input = LotRequest;

    fn execute(&self, context: &mut Context, _input: Self::Input) -> HandlerResult<StepDecision> {
        LOT_STATE.set(
            context,
            LotState { status: LotStatus::Open, next_sequence: 1, oldest_chunk: 0 },
        )?;
        Ok(StepDecision::go_to(&AwaitActivity, AwaitInput { ending: None }))
    }
}

// dex:group group-id:lifecycle group-label:"Lot lifecycle"
// dex:explanation text:"Record queued bids in order, restart the 30-day clock, and end the lot on a seller close or 30 quiet days."
#[derive(Default)]
pub struct AwaitActivity;

impl Step for AwaitActivity {
    type Input = AwaitInput;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_load_attribute_map_instance(BID_CHUNKS.load(CURRENT_CHUNK))
    }

    fn wait_for(&self, _context: &mut Context, input: Self::Input) -> HandlerResult<Wait> {
        if input.ending.is_some() {
            // Only queued bids remain to be recorded.
            return Ok(Wait::until(INCOMING_BIDS.at_least(1)));
        }
        // Bids are declared first, so bids accepted before a close are recorded first.
        Ok(Wait::any_of([
            INCOMING_BIDS.at_least(1),
            CLOSING_NOTES.for_one(),
            Timer::by_duration(Duration::from_secs(INACTIVITY_DAYS * 24 * 3600)).with_id(INACTIVITY_TIMER),
        ]))
    }

    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        let bids = INCOMING_BIDS.condition_results(context)?;
        let mut ending = input.ending;
        if ending.is_none() {
            if let Some(note) = CLOSING_NOTES.condition_results(context)?.into_iter().next() {
                ending = Some(LotEnding::ClosedBySeller { note });
            } else if bids.is_empty() && context.has_any_timer_fired() {
                ending = Some(LotEnding::Unsold);
            }
        }

        let mut state = LOT_STATE.get_required(context)?;
        if !bids.is_empty() {
            record_bids(context, &mut state, bids)?;
        }
        if let Some(ending) = ending {
            state.status = LotStatus::Ended(ending.clone());
            LOT_STATE.set(context, state)?;
            // Completes only if no bid was queued meanwhile; otherwise record it first.
            return Ok(StepDecision::force_complete_if_channels_empty(
                ending.clone(),
                StepMovement::to(&AwaitActivity, AwaitInput { ending: Some(ending) }),
                [INCOMING_BIDS.when_empty()],
            ));
        }
        LOT_STATE.set(context, state)?;
        // A new execution registers a new wait, restarting the 30 days.
        Ok(StepDecision::go_to(&AwaitActivity, AwaitInput { ending: None }))
    }
}

/// Appends bids to the chunked log, archives full chunks, and prunes old ones.
fn record_bids(context: &mut Context, state: &mut LotState, bids: Vec<Bid>) -> HandlerResult<()> {
    let old_archived = (state.next_sequence - 1) / PAGE_SIZE;
    let last_sequence = state.next_sequence - 1 + bids.len() as u64;
    let archived_after = last_sequence / PAGE_SIZE;
    let keep_from = archived_after.saturating_sub(RETAINED_ARCHIVED_CHUNKS);

    let mut current = BID_CHUNKS.get(context, CURRENT_CHUNK)?.unwrap_or_default();
    for bid in bids {
        let sequence = state.next_sequence;
        state.next_sequence += 1;
        current.push(BidRecord { sequence, bidder: bid.bidder, amount_cents: bid.amount_cents });
        if current.len() as u64 == PAGE_SIZE {
            let chunk = (sequence - 1) / PAGE_SIZE;
            let full = std::mem::take(&mut current);
            if chunk >= keep_from {
                BID_CHUNKS.set(context, &archive_key(chunk), full)?;
            }
        }
    }
    BID_CHUNKS.set(context, CURRENT_CHUNK, current)?;

    // Drop archives that fell out of the retained window, only those that exist.
    for chunk in state.oldest_chunk..keep_from.min(old_archived) {
        BID_CHUNKS.delete(context, &archive_key(chunk))?;
    }
    state.oldest_chunk = state.oldest_chunk.max(keep_from);
    Ok(())
}
