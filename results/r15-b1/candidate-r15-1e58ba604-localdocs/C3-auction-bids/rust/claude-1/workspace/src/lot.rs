//! One auction lot = one long-lived Flow (Flow ID = lot ID).
//!
//! Every bid and the seller's "end" are messages on ONE Channel (`lot-inbox`), so
//! their order is the order Dex accepted them. RPCs only publish (no lock), so
//! concurrent bidders never conflict. One waiting Step applies the messages in
//! order, restarts the 30-day idle Timer on every wake-up, and keeps the newest
//! bids in chunked AttributeMap instances.
use std::collections::HashMap;
use std::sync::LazyLock;
use std::time::Duration;

use dex_sdk::{
    Attribute, AttributeMap, Channel, Context, Flow, HandlerResult, PersistenceSchema, Registry,
    Rpc, RpcList, RpcResult, SdkResult, Step, StepDecision, StepList, StepOptions, Timer, Wait,
};
use serde::{Deserialize, Serialize};

pub const CHUNK_SIZE: u64 = 50;
/// Chunks kept: 41 * 50 >= 2000 newest bids (older chunks are dropped).
pub const KEPT_CHUNKS: u64 = 41;
pub const IDLE_SECONDS: u64 = 30 * 24 * 3600;

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct LotInput {
    pub lot_id: String,
    pub description: String,
    /// Idle limit before the lot ends unsold. `None` = 30 days (tests may shorten it).
    #[serde(default)]
    pub idle_seconds: Option<u64>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct Bid {
    pub seq: u64,
    pub bidder: String,
    pub amount_cents: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub enum LotStatus {
    Open,
    /// Ended by the seller with a closing note.
    Ended { note: String },
    /// Ended on its own after the idle period with no bids.
    Unsold,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct LotState {
    pub status: LotStatus,
    pub total_bids: u64,
    /// Oldest bid sequence still kept.
    pub first_retained_seq: u64,
    /// Messages that arrived after the end and were not counted.
    pub late_refused: u64,
}

impl Default for LotState {
    fn default() -> Self {
        Self { status: LotStatus::Open, total_bids: 0, first_retained_seq: 1, late_refused: 0 }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, Default)]
pub struct BidChunk {
    pub bids: Vec<Bid>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub enum InboxMessage {
    Bid { bidder: String, amount_cents: i64 },
    End { note: String },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct BidRequest {
    pub bidder: String,
    pub amount_cents: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Receipt {
    pub accepted: bool,
    pub reason: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct BidPage {
    /// Newest first, at most 50.
    pub bids: Vec<Bid>,
    pub page: u32,
    pub has_older: bool,
    pub state: LotState,
}

pub static LOT: LazyLock<Attribute<LotState>> = LazyLock::new(|| Attribute::new("lot-state"));
pub static CHUNKS: LazyLock<AttributeMap<BidChunk>> =
    LazyLock::new(|| AttributeMap::new("bid-chunks"));
pub static INBOX: LazyLock<Channel<InboxMessage>> = LazyLock::new(|| Channel::new("lot-inbox"));

pub const PLACE_BID: Rpc<BidRequest, Receipt> = Rpc::new("PlaceBid");
pub const END_AUCTION: Rpc<String, Receipt> = Rpc::new("EndAuction");
pub const GET_BIDS: Rpc<u32, BidPage> = Rpc::new("GetBids");

pub fn create_registry() -> SdkResult<Registry> {
    Registry::new().register(AuctionLotFlow::default())
}

fn refuse(reason: &str) -> RpcResult<Receipt> {
    RpcResult::new(Receipt { accepted: false, reason: Some(reason.to_string()) })
}

fn accept() -> RpcResult<Receipt> {
    RpcResult::new(Receipt { accepted: true, reason: None })
}

#[derive(Default)]
pub struct AuctionLotFlow {
    collect_bids: CollectBids,
    after_end: DrainAfterEnd,
}

impl Flow for AuctionLotFlow {
    type StartInput = LotInput;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.collect_bids).and(&self.after_end)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new().attribute(&LOT).attribute_map(&CHUNKS).channel(&INBOX)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .function(PLACE_BID, Self::place_bid)
            .function(END_AUCTION, Self::end_auction)
            .function(GET_BIDS.load_attribute_map(&CHUNKS), Self::get_bids)
    }
}

impl AuctionLotFlow {
    // No lock, no external call: it only validates and publishes, so concurrent
    // bidders never conflict with each other.
    fn place_bid(&self, context: &mut Context, bid: BidRequest) -> HandlerResult<RpcResult<Receipt>> {
        if bid.bidder.trim().is_empty() {
            return Ok(refuse("a bid needs a bidder"));
        }
        if bid.amount_cents <= 0 {
            return Ok(refuse("the bid amount must be greater than zero"));
        }
        let state = LOT.get(context)?.unwrap_or_default();
        if state.status != LotStatus::Open {
            return Ok(refuse("the auction has ended"));
        }
        INBOX.publish(
            context,
            InboxMessage::Bid { bidder: bid.bidder.trim().to_string(), amount_cents: bid.amount_cents },
        )?;
        Ok(accept())
    }

    fn end_auction(&self, context: &mut Context, note: String) -> HandlerResult<RpcResult<Receipt>> {
        let state = LOT.get(context)?.unwrap_or_default();
        if state.status != LotStatus::Open {
            return Ok(refuse("the auction has already ended"));
        }
        INBOX.publish(context, InboxMessage::End { note })?;
        Ok(accept())
    }

    // Read-only: one consistent snapshot of the state and the chunks.
    fn get_bids(&self, context: &mut Context, page: u32) -> HandlerResult<RpcResult<BidPage>> {
        let state = LOT.get(context)?.unwrap_or_default();
        let skip = u64::from(page) * CHUNK_SIZE;
        let mut bids = Vec::new();
        let mut has_older = false;
        if state.total_bids > skip {
            let hi = state.total_bids - skip; // newest seq on this page
            let lo = hi.saturating_sub(CHUNK_SIZE - 1).max(state.first_retained_seq);
            if hi >= lo {
                let mut chunks: HashMap<u64, BidChunk> = HashMap::new();
                for seq in (lo..=hi).rev() {
                    let idx = (seq - 1) / CHUNK_SIZE;
                    if !chunks.contains_key(&idx) {
                        chunks.insert(idx, CHUNKS.get(context, &idx.to_string())?.unwrap_or_default());
                    }
                    if let Some(b) = chunks[&idx].bids.iter().find(|b| b.seq == seq) {
                        bids.push(b.clone());
                    }
                }
                has_older = lo > state.first_retained_seq;
            }
        }
        Ok(RpcResult::new(BidPage { bids, page, has_older, state }))
    }
}

// dex:group group-id:bidding group-label:"Bidding"
// dex:explanation text:"Applies queued bids in order, ends the lot on the seller's note, or as unsold after the idle period."
#[derive(Default)]
struct CollectBids;

impl Step for CollectBids {
    type Input = LotInput;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_load_attribute_map(&CHUNKS).execute_load_channel(&INBOX)
    }

    fn wait_for(&self, _context: &mut Context, input: Self::Input) -> HandlerResult<Wait> {
        let idle = input.idle_seconds.unwrap_or(IDLE_SECONDS);
        // Waking on a message and looping back restarts the idle Timer.
        Ok(Wait::any_of([
            INBOX.at_least(1),
            Timer::by_duration(Duration::from_secs(idle)),
        ]))
    }

    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        let mut state = LOT.get(context)?.unwrap_or_default();
        if context.has_any_timer_fired() {
            // A message admitted just before the Timer won is still pending: it counts.
            if INBOX.size(context)? > 0 {
                return Ok(StepDecision::go_to(&CollectBids, input));
            }
            state.status = LotStatus::Unsold;
            LOT.set(context, state)?;
            return Ok(StepDecision::go_to(&DrainAfterEnd, input));
        }

        let messages = INBOX.condition_results(context)?;
        let mut cache: HashMap<u64, BidChunk> = HashMap::new();
        let mut ended = false;
        for message in messages {
            if ended {
                state.late_refused += 1;
                continue;
            }
            match message {
                InboxMessage::Bid { bidder, amount_cents } => {
                    state.total_bids += 1;
                    let seq = state.total_bids;
                    let idx = (seq - 1) / CHUNK_SIZE;
                    if !cache.contains_key(&idx) {
                        let c = CHUNKS.get(context, &idx.to_string())?.unwrap_or_default();
                        cache.insert(idx, c);
                    }
                    if let Some(c) = cache.get_mut(&idx) {
                        c.bids.push(Bid { seq, bidder, amount_cents });
                    }
                }
                InboxMessage::End { note } => {
                    state.status = LotStatus::Ended { note };
                    ended = true;
                }
            }
        }
        for (idx, chunk) in cache {
            CHUNKS.set(context, &idx.to_string(), chunk)?;
        }
        // Drop chunks older than the newest KEPT_CHUNKS.
        if state.total_bids > 0 {
            let newest = (state.total_bids - 1) / CHUNK_SIZE;
            if newest >= KEPT_CHUNKS {
                let oldest_kept = newest - (KEPT_CHUNKS - 1);
                for key in CHUNKS.all_instance_keys(context)? {
                    if key.parse::<u64>().map(|i| i < oldest_kept).unwrap_or(false) {
                        CHUNKS.delete(context, &key)?;
                    }
                }
                state.first_retained_seq = oldest_kept * CHUNK_SIZE + 1;
            }
        }
        LOT.set(context, state)?;
        if ended {
            Ok(StepDecision::go_to(&DrainAfterEnd, input))
        } else {
            Ok(StepDecision::go_to(&CollectBids, input))
        }
    }
}

// dex:group group-id:ended group-label:"Ended"
// dex:explanation text:"After the lot ended, counts and discards messages that raced the end so none is silently stuck."
#[derive(Default)]
struct DrainAfterEnd;

impl Step for DrainAfterEnd {
    type Input = LotInput;

    fn wait_for(&self, _context: &mut Context, _input: Self::Input) -> HandlerResult<Wait> {
        Ok(Wait::until(INBOX.at_least(1)))
    }

    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        let n = INBOX.condition_results(context)?.len() as u64;
        let mut state = LOT.get(context)?.unwrap_or_default();
        state.late_refused += n;
        LOT.set(context, state)?;
        Ok(StepDecision::go_to(&DrainAfterEnd, input))
    }
}
