//! `AuctionLotFlow`: one durable Flow per auction lot.
//!
//! Design
//! * `PlaceBid` validates and only *publishes* to the `bids` Channel. It takes no
//!   lock and writes no shared state, so concurrent bidders never conflict, and
//!   Channel FIFO order is the order in which bids were accepted.
//! * One looping Step (`AwaitBids`) is the only writer of the bid history. It
//!   consumes bids in batches, records them, and restarts the 30-day inactivity
//!   Timer by looping to a fresh execution.
//! * History is kept in 50-bid chunks (one AttributeMap instance each) plus a
//!   small tail Attribute for the partly filled chunk. Whole chunks older than the
//!   newest 2,000 bids are deleted.
//! * The Flow closes with `force_complete_if_channels_empty` on the bids Channel,
//!   so every bid accepted before the close is recorded first.

use std::sync::LazyLock;
use std::time::Duration;

use dex_sdk::{
    Attribute, AttributeMap, Channel, Context, Flow, HandlerResult, PersistenceSchema, Rpc,
    RpcList, RpcResult, Step, StepDecision, StepList, StepMovement, StepOptions, Timer, Wait,
};
use serde::{Deserialize, Serialize};

pub const CHUNK_SIZE: u64 = 50;
pub const RETAINED_BIDS: u64 = 2_000;
pub const PAGE_SIZE: u64 = 50;
/// Largest batch one Step execution records.
const MAX_BATCH: usize = 500;
pub const INACTIVITY: Duration = Duration::from_secs(30 * 24 * 3600);

// ---------- types ----------

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct LotRequest {
    pub lot_id: String,
    pub title: String,
}

/// A bid as submitted. The amount is in US cents (no floating point money).
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct BidRequest {
    pub bidder: String,
    pub amount_cents: i64,
}

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
pub enum BidOutcome {
    Accepted,
    Refused { reasons: Vec<String> },
    LotEnded,
}

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
pub enum EndOutcome {
    Requested,
    AlreadyEnded,
}

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
pub struct StoredBid {
    pub sequence: u64,
    pub bidder: String,
    pub amount_cents: i64,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct HistoryStats {
    /// Bids recorded so far; also the sequence of the newest bid.
    #[serde(default)]
    pub recorded: u64,
    /// First chunk index that may still exist.
    #[serde(default)]
    pub oldest_chunk: u64,
}

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
pub enum LotState {
    Open,
    /// Seller ended it; carries the closing note.
    Ended { note: String },
    /// No bid for 30 days.
    Unsold,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Closing {
    pub state: LotState,
}

// ---------- definitions ----------

pub static LOT_STATE: LazyLock<Attribute<LotState>> = LazyLock::new(|| Attribute::new("lot-state"));
pub static LOT_TITLE: LazyLock<Attribute<String>> = LazyLock::new(|| Attribute::new("lot-title"));
pub static END_REQUESTED: LazyLock<Attribute<bool>> =
    LazyLock::new(|| Attribute::new("end-requested"));
pub static HISTORY_STATS: LazyLock<Attribute<HistoryStats>> =
    LazyLock::new(|| Attribute::new("history-stats"));
pub static HISTORY_TAIL: LazyLock<Attribute<Vec<StoredBid>>> =
    LazyLock::new(|| Attribute::new("history-tail"));
pub static HISTORY_CHUNKS: LazyLock<AttributeMap<Vec<StoredBid>>> =
    LazyLock::new(|| AttributeMap::new("history-chunks"));
pub static BIDS: LazyLock<Channel<BidRequest>> = LazyLock::new(|| Channel::new("bids"));
pub static END_NOTES: LazyLock<Channel<String>> = LazyLock::new(|| Channel::new("end-notes"));

pub const PLACE_BID: Rpc<BidRequest, BidOutcome> = Rpc::new("PlaceBid");
pub const END_AUCTION: Rpc<String, EndOutcome> = Rpc::new("EndAuction");

pub fn chunk_key(index: u64) -> String {
    format!("{index:012}")
}

/// Pure validation shared by the RPC and tests.
pub fn validate_bid(bid: &BidRequest) -> Vec<String> {
    let mut reasons = Vec::new();
    if bid.bidder.trim().is_empty() {
        reasons.push("a bid needs a bidder".to_string());
    }
    if bid.amount_cents <= 0 {
        reasons.push("the bid amount must be greater than zero dollars".to_string());
    }
    reasons
}

// ---------- history layout (pure) ----------

/// Which bids a page shows and which sealed chunks hold them.
#[derive(Debug, PartialEq)]
pub struct PagePlan {
    pub newest: u64,
    pub oldest: u64,
    pub sealed_chunks: Vec<u64>,
    pub next_page: Option<u64>,
}

/// `page` 0 is the newest. Only the newest `RETAINED_BIDS` bids are visible.
pub fn plan_page(recorded: u64, page: u64) -> Option<PagePlan> {
    let visible = recorded.min(RETAINED_BIDS);
    let skipped = page.checked_mul(PAGE_SIZE)?;
    if skipped >= visible {
        return None;
    }
    let newest = recorded - skipped;
    let floor = recorded - visible + 1;
    let oldest = newest.saturating_sub(PAGE_SIZE - 1).max(floor);
    let sealed = recorded / CHUNK_SIZE; // chunks 0..sealed are full
    let sealed_chunks = ((oldest - 1) / CHUNK_SIZE..=(newest - 1) / CHUNK_SIZE)
        .filter(|chunk| *chunk < sealed)
        .collect();
    let next_page = (oldest > floor).then_some(page + 1);
    Some(PagePlan { newest, oldest, sealed_chunks, next_page })
}

// ---------- Flow ----------

pub struct AuctionLotFlow {
    open_lot: OpenLot,
    await_bids: AwaitBids,
}

impl AuctionLotFlow {
    pub fn with_inactivity(inactivity: Duration) -> Self {
        Self { open_lot: OpenLot, await_bids: AwaitBids { inactivity } }
    }

    fn place_bid(&self, context: &mut Context, bid: BidRequest) -> HandlerResult<RpcResult<BidOutcome>> {
        let reasons = validate_bid(&bid);
        if !reasons.is_empty() {
            return Ok(RpcResult::new(BidOutcome::Refused { reasons }));
        }
        if END_REQUESTED.get(context)?.unwrap_or(false) {
            return Ok(RpcResult::new(BidOutcome::LotEnded));
        }
        BIDS.publish(context, bid)?;
        Ok(RpcResult::new(BidOutcome::Accepted))
    }

    fn end_auction(&self, context: &mut Context, note: String) -> HandlerResult<RpcResult<EndOutcome>> {
        if END_REQUESTED.get(context)?.unwrap_or(false) {
            return Ok(RpcResult::new(EndOutcome::AlreadyEnded));
        }
        END_REQUESTED.set(context, true)?;
        END_NOTES.publish(context, note)?;
        Ok(RpcResult::new(EndOutcome::Requested))
    }
}

impl Default for AuctionLotFlow {
    fn default() -> Self {
        Self::with_inactivity(INACTIVITY)
    }
}

impl Flow for AuctionLotFlow {
    type StartInput = LotRequest;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.open_lot).and(&self.await_bids)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&LOT_STATE)
            .attribute(&LOT_TITLE)
            .attribute(&END_REQUESTED)
            .attribute(&HISTORY_STATS)
            .attribute(&HISTORY_TAIL)
            .attribute_map(&HISTORY_CHUNKS)
            .channel(&BIDS)
            .channel(&END_NOTES)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .function(PLACE_BID, Self::place_bid)
            .function(END_AUCTION, Self::end_auction)
    }
}

// ---------- Steps ----------

#[derive(Default)]
struct OpenLot;

impl Step for OpenLot {
    type Input = LotRequest;

    fn execute(&self, context: &mut Context, lot: Self::Input) -> HandlerResult<StepDecision> {
        LOT_STATE.set(context, LotState::Open)?;
        LOT_TITLE.set(context, lot.title)?;
        END_REQUESTED.set(context, false)?;
        HISTORY_STATS.set(context, HistoryStats::default())?;
        HISTORY_TAIL.set(context, Vec::new())?;
        Ok(StepDecision::go_to(&AwaitBids::marker(), None::<Closing>))
    }
}

struct AwaitBids {
    inactivity: Duration,
}

impl AwaitBids {
    /// Only the type matters for `go_to`.
    fn marker() -> Self {
        Self { inactivity: INACTIVITY }
    }
}

impl Step for AwaitBids {
    /// `Some` once the lot is known to be closing; the Step then only drains bids.
    type Input = Option<Closing>;

    fn wait_for(&self, _context: &mut Context, closing: Self::Input) -> HandlerResult<Wait> {
        if closing.is_some() {
            return Ok(Wait::until(BIDS.at_most(MAX_BATCH)));
        }
        // Bids are declared first: when bids and the end note are both ready, the
        // bids win, so bids accepted before the end are recorded first.
        Ok(Wait::any_of([
            BIDS.range(Some(1), Some(MAX_BATCH)),
            END_NOTES.for_one(),
            Timer::by_duration(self.inactivity),
        ]))
    }

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
    }

    fn execute(&self, context: &mut Context, closing: Self::Input) -> HandlerResult<StepDecision> {
        let mut closing = closing;
        let mut bids = Vec::new();
        if closing.is_none() {
            if context.has_any_timer_fired() {
                closing = Some(Closing { state: LotState::Unsold });
            } else {
                bids = BIDS.condition_results(context)?;
                if bids.is_empty() {
                    let notes = END_NOTES.condition_results(context)?;
                    let note = notes.into_iter().next().unwrap_or_default();
                    closing = Some(Closing { state: LotState::Ended { note } });
                }
            }
        } else {
            bids = BIDS.condition_results(context)?;
        }
        if !bids.is_empty() {
            record_bids(context, bids)?;
        }
        match closing {
            None => Ok(StepDecision::go_to(&AwaitBids::marker(), None::<Closing>)),
            Some(closing) => {
                LOT_STATE.set(context, closing.state.clone())?;
                // Atomic: close only if no bid slipped in; otherwise record it first.
                Ok(StepDecision::force_complete_if_channels_empty(
                    closing.state.clone(),
                    StepMovement::to(&AwaitBids::marker(), Some(closing)),
                    [BIDS.when_empty()],
                ))
            }
        }
    }
}

/// Append `bids` to the history, seal full chunks, and drop chunks older than the
/// newest `RETAINED_BIDS` bids.
fn record_bids(context: &mut Context, bids: Vec<BidRequest>) -> HandlerResult<()> {
    let mut stats = HISTORY_STATS.get(context)?.unwrap_or_default();
    let mut tail = HISTORY_TAIL.get(context)?.unwrap_or_default();
    let final_count = stats.recorded + bids.len() as u64;
    let keep_from = final_count.saturating_sub(RETAINED_BIDS); // seqs <= this are stale
    for bid in bids {
        stats.recorded += 1;
        tail.push(StoredBid {
            sequence: stats.recorded,
            bidder: bid.bidder,
            amount_cents: bid.amount_cents,
        });
        if tail.len() as u64 == CHUNK_SIZE {
            let index = (stats.recorded - 1) / CHUNK_SIZE;
            let chunk = std::mem::take(&mut tail);
            if stats.recorded > keep_from {
                HISTORY_CHUNKS.set(context, &chunk_key(index), chunk)?;
            }
        }
    }
    // Delete only chunks that are entirely older than the retained window.
    while (stats.oldest_chunk + 1) * CHUNK_SIZE <= keep_from {
        HISTORY_CHUNKS.delete(context, &chunk_key(stats.oldest_chunk))?;
        stats.oldest_chunk += 1;
    }
    HISTORY_TAIL.set(context, tail)?;
    HISTORY_STATS.set(context, stats)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validation() {
        assert!(validate_bid(&BidRequest { bidder: "a".into(), amount_cents: 1 }).is_empty());
        assert_eq!(validate_bid(&BidRequest { bidder: " ".into(), amount_cents: 0 }).len(), 2);
        assert_eq!(validate_bid(&BidRequest { bidder: "a".into(), amount_cents: -5 }).len(), 1);
    }

    #[test]
    fn paging() {
        assert_eq!(plan_page(0, 0), None);
        let p = plan_page(120, 0).unwrap();
        assert_eq!((p.newest, p.oldest), (120, 71));
        assert_eq!(p.sealed_chunks, vec![1]); // seqs 71..100 in chunk 1; 101..120 in tail
        assert_eq!(p.next_page, Some(1));
        let p = plan_page(120, 2).unwrap();
        assert_eq!((p.newest, p.oldest, p.next_page), (20, 1, None));
        let p = plan_page(100_000, 39).unwrap();
        assert_eq!((p.newest, p.oldest, p.next_page), (98_050, 98_001, None));
        assert_eq!(plan_page(100_000, 40), None);
    }
}
