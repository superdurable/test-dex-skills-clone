//! The auction lot Flow: one durable run per lot.
//!
//! Bids arrive through the `PlaceBid` RPC, which only validates and publishes to a
//! Channel. One waiting Step consumes the Channel, is the only writer of the bid
//! history, and loops back to itself so the 30-day unsold Timer restarts after
//! every bid. The history is a sequentially chunked AttributeMap that keeps only
//! the most recent bids.

use std::sync::LazyLock;
use std::time::Duration;

use dex_sdk::{
    Attribute, AttributeMap, Channel, Context, Flow, HandlerResult, PersistenceSchema, Rpc,
    RpcList, RpcResult, Step, StepDecision, StepList, StepMovement, StepOptions, Timer, Wait,
};
use serde::{Deserialize, Serialize};

/// Bids per chunk. Equal to the read page size, so a page touches at most two chunks.
pub const CHUNK_SIZE: u64 = 50;
/// Archived chunks kept besides `current`: 40 x 50 = 2,000 bids at minimum.
pub const RETAINED_ARCHIVED_CHUNKS: u64 = 40;
/// Longest the lot stays open without a bid.
pub const UNSOLD_AFTER: Duration = Duration::from_secs(30 * 24 * 3600);
/// Most bids one recording pass takes from the queue.
const MAX_BIDS_PER_PASS: usize = 500;
/// Id of the inactivity Timer (the controller can skip it in demos and tests).
pub const UNSOLD_TIMER_ID: &str = "unsold-timer";
pub const CURRENT_CHUNK: &str = "current";

// ---- Types that cross Dex ----

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct LotRequest {
    pub lot_id: String,
    pub title: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct BidRequest {
    pub bidder: String,
    /// Amount in US dollars, as whole cents.
    pub amount_cents: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct BidReceipt {
    pub accepted: bool,
    pub reason: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Bid {
    pub sequence: u64,
    pub bidder: String,
    pub amount_cents: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct EndRequest {
    pub closing_note: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub enum EndOutcome {
    SellerClosed,
    Unsold,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct LotEnd {
    pub outcome: EndOutcome,
    pub closing_note: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub enum LotStatus {
    Open,
    Ended { outcome: EndOutcome, closing_note: Option<String> },
}

/// Bookkeeping for the bid history.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct BidLedger {
    /// Sequence number the next accepted bid gets (equals bids recorded so far).
    pub next_sequence: u64,
    /// First sequence of the oldest archived chunk still kept.
    pub oldest_retained_start: u64,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct AwaitInput {
    /// Set once an end was decided and the remaining queued bids are being drained.
    pub pending_end: Option<LotEnd>,
}

// ---- Schema ----

pub static LOT_STATUS: LazyLock<Attribute<LotStatus>> =
    LazyLock::new(|| Attribute::new("lot-status"));
pub static BID_LEDGER: LazyLock<Attribute<BidLedger>> =
    LazyLock::new(|| Attribute::new("bid-ledger"));
pub static BID_CHUNKS: LazyLock<AttributeMap<Vec<Bid>>> =
    LazyLock::new(|| AttributeMap::new("bid-chunks"));
pub static INCOMING_BIDS: LazyLock<Channel<BidRequest>> =
    LazyLock::new(|| Channel::new("incoming-bids"));
pub static END_REQUESTS: LazyLock<Channel<EndRequest>> =
    LazyLock::new(|| Channel::new("end-requests"));

pub const PLACE_BID: Rpc<BidRequest, BidReceipt> = Rpc::new("PlaceBid");
pub const END_AUCTION: Rpc<EndRequest, ()> = Rpc::new("EndAuction");

/// Key of an archived chunk: fixed-width so keys sort by sequence.
pub fn archive_key(first_sequence: u64) -> String {
    format!("{first_sequence:020}")
}

// ---- Flow ----

#[derive(Default)]
pub struct AuctionLotFlow {
    open_lot: OpenLot,
    await_bids: AwaitBids,
}

impl Flow for AuctionLotFlow {
    type StartInput = LotRequest;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.open_lot).and(&self.await_bids)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&LOT_STATUS)
            .attribute(&BID_LEDGER)
            .attribute_map(&BID_CHUNKS)
            .channel(&INCOMING_BIDS)
            .channel(&END_REQUESTS)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .function(PLACE_BID, Self::place_bid)
            .procedure(END_AUCTION, Self::end_auction)
    }
}

impl AuctionLotFlow {
    /// Validates and queues a bid. Takes no lock, so concurrent bidders never conflict.
    fn place_bid(&self, context: &mut Context, bid: BidRequest) -> HandlerResult<RpcResult<BidReceipt>> {
        if let Some(reason) = invalid_bid_reason(&bid) {
            return Ok(RpcResult::new(BidReceipt { accepted: false, reason: Some(reason) }));
        }
        let bid = BidRequest { bidder: bid.bidder.trim().to_string(), ..bid };
        INCOMING_BIDS.publish(context, bid)?;
        Ok(RpcResult::new(BidReceipt { accepted: true, reason: None }))
    }

    fn end_auction(&self, context: &mut Context, request: EndRequest) -> HandlerResult<()> {
        END_REQUESTS.publish(context, request)
    }
}

pub fn invalid_bid_reason(bid: &BidRequest) -> Option<String> {
    if bid.bidder.trim().is_empty() {
        return Some("a bid needs a bidder".to_string());
    }
    if bid.amount_cents <= 0 {
        return Some("the bid amount must be more than $0.00".to_string());
    }
    None
}

// ---- Steps ----

// dex:group group-id:lifecycle group-label:"Lot lifecycle"
// dex:explanation text:"Open the lot for bidding and start an empty bid history."
#[derive(Default)]
pub struct OpenLot;

impl Step for OpenLot {
    type Input = LotRequest;

    fn execute(&self, context: &mut Context, _lot: Self::Input) -> HandlerResult<StepDecision> {
        LOT_STATUS.set(context, LotStatus::Open)?;
        BID_LEDGER.set(context, BidLedger::default())?;
        Ok(StepDecision::go_to(&AwaitBids, AwaitInput::default()))
    }
}

// dex:group group-id:lifecycle group-label:"Lot lifecycle"
// dex:explanation text:"Record queued bids in order, restart the 30-day clock on each bid, and end the lot on the seller's request or after 30 days without bids."
#[derive(Default)]
pub struct AwaitBids;

impl Step for AwaitBids {
    type Input = AwaitInput;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_load_attribute_map_instance(BID_CHUNKS.load(CURRENT_CHUNK))
            .execute_load_channel(&INCOMING_BIDS)
    }

    fn wait_for(&self, _context: &mut Context, input: Self::Input) -> HandlerResult<Wait> {
        let bids = INCOMING_BIDS.range(Some(1), Some(MAX_BIDS_PER_PASS));
        if input.pending_end.is_some() {
            // Draining: queued bids exist, so this is ready at once and no Timer is needed.
            return Ok(Wait::until(bids));
        }
        // Bids are declared first: when several are ready, queued bids win and are
        // recorded before an end request or the Timer is acted on.
        Ok(Wait::any_of([
            bids,
            END_REQUESTS.for_one(),
            Timer::by_duration(UNSOLD_AFTER).with_id(UNSOLD_TIMER_ID),
        ]))
    }

    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        let bids = INCOMING_BIDS.condition_results(context)?;
        let mut end = input.pending_end;

        if !bids.is_empty() {
            record_bids(context, bids)?;
        } else if end.is_none() {
            let requests = END_REQUESTS.condition_results(context)?;
            if let Some(request) = requests.into_iter().next() {
                let note = request.closing_note.trim().to_string();
                end = Some(LotEnd {
                    outcome: EndOutcome::SellerClosed,
                    closing_note: if note.is_empty() { None } else { Some(note) },
                });
            } else if context.has_any_timer_fired() {
                end = Some(LotEnd { outcome: EndOutcome::Unsold, closing_note: None });
            }
        }

        match end {
            None => Ok(StepDecision::go_to(&AwaitBids, AwaitInput::default())),
            Some(end) => {
                LOT_STATUS.set(
                    context,
                    LotStatus::Ended { outcome: end.outcome, closing_note: end.closing_note.clone() },
                )?;
                // Complete only if no accepted bid is still queued; otherwise come back,
                // record those bids, and try again. An accepted bid is never lost.
                Ok(StepDecision::force_complete_if_channels_empty(
                    end.clone(),
                    StepMovement::to(&AwaitBids, AwaitInput { pending_end: Some(end) }),
                    [INCOMING_BIDS.when_empty()],
                ))
            }
        }
    }
}

/// Appends bids to the history, archiving full chunks and dropping expired ones.
fn record_bids(context: &mut Context, requests: Vec<BidRequest>) -> HandlerResult<()> {
    let mut ledger = BID_LEDGER.get_required(context)?;
    let mut current = BID_CHUNKS.get(context, CURRENT_CHUNK)?.unwrap_or_default();
    for request in requests {
        current.push(Bid {
            sequence: ledger.next_sequence,
            bidder: request.bidder,
            amount_cents: request.amount_cents,
        });
        ledger.next_sequence += 1;
        if current.len() as u64 == CHUNK_SIZE {
            let start = ledger.next_sequence - CHUNK_SIZE;
            BID_CHUNKS.set(context, &archive_key(start), std::mem::take(&mut current))?;
            let keep = (RETAINED_ARCHIVED_CHUNKS - 1) * CHUNK_SIZE;
            if start >= keep + CHUNK_SIZE {
                BID_CHUNKS.delete(context, &archive_key(start - keep - CHUNK_SIZE))?;
            }
            ledger.oldest_retained_start = start.saturating_sub(keep);
        }
    }
    BID_CHUNKS.set(context, CURRENT_CHUNK, current)?;
    BID_LEDGER.set(context, ledger)
}
