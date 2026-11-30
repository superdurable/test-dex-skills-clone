//! One Flow run per lot. Flow ID = lot ID.
//!
//! Design (see README.md):
//! * `PlaceBid` RPC validates and publishes to the `BIDS` Channel. No lock, so
//!   concurrent bidders never conflict.
//! * `AwaitBids` is the only writer of the bid history. It races bids, the
//!   seller's end note and a 30-day inactivity Timer, then loops to itself
//!   (fresh Timer = "every new bid restarts the 30 days").
//! * The bid history is a sequentially chunked AttributeMap: chunks of 50 bids
//!   (= one page), 40 archived chunks + `current` (>= 2,000 newest bids kept).

use std::sync::LazyLock;
use std::time::Duration;

use dex_sdk::*;
use serde::{Deserialize, Serialize};

pub const PAGE_SIZE: u64 = 50;
/// Archived chunks kept besides `current`: 40 * 50 = 2,000 bids.
pub const RETAINED_ARCHIVES: u64 = 40;
pub const INACTIVITY_TIMER: &str = "inactivity-window";
const MAX_BATCH: usize = 50;
const INACTIVITY_WINDOW: Duration = Duration::from_secs(30 * 24 * 3600);

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct LotRequest {
    pub lot_id: String,
    pub title: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Bid {
    pub bidder: String,
    /// Amount in US cents (so the amount is exact).
    pub amount_cents: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct StoredBid {
    pub sequence: u64,
    pub bidder: String,
    pub amount_cents: i64,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Chunk {
    pub start_sequence: u64,
    pub bids: Vec<StoredBid>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
pub struct Ledger {
    /// Sequence the next accepted bid receives == total bids ever recorded.
    pub next_sequence: u64,
    /// Oldest archived chunk index still stored.
    pub oldest_retained_chunk: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct EndNote {
    pub note: String,
}

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
pub enum LotState {
    Open,
    /// Ended by the seller.
    Ended,
    /// Ended on its own after 30 days without a bid.
    Unsold,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct LotStatus {
    pub state: LotState,
    pub title: String,
    pub closing_note: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub enum BidOutcome {
    Accepted,
    Refused { reason: String },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct LotResult {
    pub state: LotState,
    pub closing_note: Option<String>,
    pub total_bids: u64,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct WaitState {
    /// Set once the seller's end note was consumed; remaining bids drain first.
    pub pending_end: Option<EndNote>,
}

pub static LOT_STATUS: LazyLock<Attribute<LotStatus>> =
    LazyLock::new(|| Attribute::new("lot-status"));
pub static LEDGER: LazyLock<Attribute<Ledger>> = LazyLock::new(|| Attribute::new("bid-ledger"));
pub static BID_CHUNKS: LazyLock<AttributeMap<Chunk>> =
    LazyLock::new(|| AttributeMap::new("bid-chunks"));
pub static BIDS: LazyLock<Channel<Bid>> = LazyLock::new(|| Channel::new("bids"));
pub static END_NOTES: LazyLock<Channel<EndNote>> = LazyLock::new(|| Channel::new("end-notes"));

pub const PLACE_BID: Rpc<Bid, BidOutcome> = Rpc::new("PlaceBid");
pub const END_AUCTION: Rpc<EndNote, ()> = Rpc::new("EndAuction");

pub fn archive_key(chunk_index: u64) -> String {
    format!("chunk-{chunk_index:012}")
}

#[derive(Default)]
pub struct LotAuctionFlow {
    open_lot: OpenLot,
    await_bids: AwaitBids,
    end_auction: EndLotBySeller,
    close_unsold: CloseLotUnsold,
}

impl Flow for LotAuctionFlow {
    type StartInput = LotRequest;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.open_lot)
            .and(&self.await_bids)
            .and(&self.end_auction)
            .and(&self.close_unsold)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&LOT_STATUS)
            .attribute(&LEDGER)
            .attribute_map(&BID_CHUNKS)
            .channel(&BIDS)
            .channel(&END_NOTES)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .function(PLACE_BID, Self::place_bid)
            .procedure(END_AUCTION, Self::end_auction_rpc)
    }
}

impl LotAuctionFlow {
    fn place_bid(&self, context: &mut Context, bid: Bid) -> HandlerResult<RpcResult<BidOutcome>> {
        if bid.bidder.trim().is_empty() {
            return Ok(RpcResult::new(BidOutcome::Refused {
                reason: "a bid needs a bidder".to_string(),
            }));
        }
        if bid.amount_cents <= 0 {
            return Ok(RpcResult::new(BidOutcome::Refused {
                reason: "the bid amount must be greater than zero".to_string(),
            }));
        }
        BIDS.publish(context, bid)?;
        Ok(RpcResult::new(BidOutcome::Accepted))
    }

    fn end_auction_rpc(&self, context: &mut Context, note: EndNote) -> HandlerResult<()> {
        END_NOTES.publish(context, note)
    }
}

// ---------------------------------------------------------------------------

/// dex:group Lifecycle
/// dex:explanation Marks the lot open and starts waiting for bids.
#[derive(Default)]
struct OpenLot;

impl Step for OpenLot {
    type Input = LotRequest;

    fn execute(&self, context: &mut Context, request: Self::Input) -> HandlerResult<StepDecision> {
        LOT_STATUS.set(
            context,
            LotStatus { state: LotState::Open, title: request.title, closing_note: None },
        )?;
        Ok(StepDecision::go_to(&AwaitBids, WaitState::default()))
    }
}

/// dex:group Bidding
/// dex:explanation Records queued bids in acceptance order; restarts the 30-day window on each pass.
#[derive(Default)]
pub struct AwaitBids;

impl Step for AwaitBids {
    type Input = WaitState;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_load_attribute_map_instance(BID_CHUNKS.load("current"))
    }

    fn wait_for(&self, _context: &mut Context, state: Self::Input) -> HandlerResult<Wait> {
        let bids = BIDS.range(Some(1), Some(MAX_BATCH));
        if state.pending_end.is_some() {
            return Ok(Wait::until(bids));
        }
        // Bids are declared first: when several are ready, queued bids win,
        // so bids accepted before the end are recorded first.
        Ok(Wait::any_of([bids, END_NOTES.for_one(), Timer::by_duration(INACTIVITY_WINDOW).with_id(INACTIVITY_TIMER)]))
    }

    fn execute(&self, context: &mut Context, state: Self::Input) -> HandlerResult<StepDecision> {
        if state.pending_end.is_none() && context.has_any_timer_fired() {
            return Ok(StepDecision::go_to(&CloseLotUnsold, ()));
        }
        if state.pending_end.is_none() {
            // Reopen after a CloseLotUnsold that found queued input and fell back here.
            let mut status = LOT_STATUS.get_required(context)?;
            if status.state == LotState::Unsold {
                status.state = LotState::Open;
                LOT_STATUS.set(context, status)?;
            }
        }
        let bids = BIDS.condition_results(context)?;
        if bids.is_empty() {
            if let Some(end) = END_NOTES.condition_results(context)?.into_iter().next() {
                return Ok(StepDecision::go_to(&EndLotBySeller, end));
            }
            return Ok(StepDecision::go_to(&AwaitBids, state));
        }
        append_bids(context, bids)?;
        match state.pending_end {
            Some(end) => Ok(StepDecision::go_to(&EndLotBySeller, end)),
            None => Ok(StepDecision::go_to(&AwaitBids, WaitState::default())),
        }
    }
}

fn append_bids(context: &mut Context, bids: Vec<Bid>) -> HandlerResult<()> {
    let mut ledger = LEDGER.get(context)?.unwrap_or_default();
    let mut current = BID_CHUNKS.get(context, "current")?.unwrap_or_else(|| Chunk {
        start_sequence: ledger.next_sequence,
        bids: Vec::new(),
    });
    for bid in bids {
        current.bids.push(StoredBid {
            sequence: ledger.next_sequence,
            bidder: bid.bidder,
            amount_cents: bid.amount_cents,
        });
        ledger.next_sequence += 1;
        if current.bids.len() as u64 == PAGE_SIZE {
            let index = current.start_sequence / PAGE_SIZE;
            let next_start = ledger.next_sequence;
            let full = std::mem::replace(
                &mut current,
                Chunk { start_sequence: next_start, bids: Vec::new() },
            );
            BID_CHUNKS.set(context, &archive_key(index), full)?;
            if index >= RETAINED_ARCHIVES {
                BID_CHUNKS.delete(context, &archive_key(index - RETAINED_ARCHIVES))?;
                ledger.oldest_retained_chunk = index - RETAINED_ARCHIVES + 1;
            }
        }
    }
    BID_CHUNKS.set(context, "current", current)?;
    LEDGER.set(context, ledger)
}

fn lot_result(context: &Context, state: LotState, note: Option<String>) -> HandlerResult<LotResult> {
    let total_bids = LEDGER.get(context)?.unwrap_or_default().next_sequence;
    Ok(LotResult { state, closing_note: note, total_bids })
}

/// dex:group Lifecycle
/// dex:explanation Seller ended the auction: records the closing note and completes once every accepted bid is stored.
#[derive(Default)]
struct EndLotBySeller;

impl Step for EndLotBySeller {
    type Input = EndNote;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_load_channel(&BIDS)
    }

    fn execute(&self, context: &mut Context, end: Self::Input) -> HandlerResult<StepDecision> {
        let mut status = LOT_STATUS.get_required(context)?;
        status.state = LotState::Ended;
        status.closing_note = Some(end.note.clone());
        LOT_STATUS.set(context, status)?;
        let result = lot_result(context, LotState::Ended, Some(end.note.clone()))?;
        Ok(StepDecision::force_complete_if_channels_empty(
            result,
            StepMovement::to(&AwaitBids, WaitState { pending_end: Some(end) }),
            [BIDS.when_empty()],
        ))
    }
}

/// dex:group Lifecycle
/// dex:explanation No bid for 30 days: the lot ends as unsold.
#[derive(Default)]
struct CloseLotUnsold;

impl Step for CloseLotUnsold {
    type Input = ();

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_load_channel(&BIDS).execute_load_channel(&END_NOTES)
    }

    fn execute(&self, context: &mut Context, _input: Self::Input) -> HandlerResult<StepDecision> {
        let total = LEDGER.get(context)?.unwrap_or_default().next_sequence;
        // Fresh Timer wins over a bid/end note that is ready at the same moment:
        // the fallback reopens the wait in that case.
        let mut status = LOT_STATUS.get_required(context)?;
        status.state = LotState::Unsold;
        LOT_STATUS.set(context, status)?;
        let result = LotResult { state: LotState::Unsold, closing_note: None, total_bids: total };
        Ok(StepDecision::force_complete_if_channels_empty(
            result,
            StepMovement::to(&AwaitBids, WaitState::default()),
            [BIDS.when_empty(), END_NOTES.when_empty()],
        ))
    }
}
