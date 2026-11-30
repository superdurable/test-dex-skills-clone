//! The lot auction Flow: one durable Flow per lot.
//!
//! Bids are published (never locked) to one Channel by the `PlaceBid` RPC, so concurrent bidders
//! never conflict and the Channel's FIFO order is the acceptance order. One `CollectBids` Step
//! drains the Channel, numbers the bids, stores them in 50-bid chunks and drops chunks that are
//! entirely older than the newest 2,000 bids. The same Step races a 30-day idle Timer; every loop
//! iteration builds a fresh Timer, so each batch of bids restarts the 30 days.
use std::collections::HashMap;
use std::sync::LazyLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use dex_sdk::*;
use serde::{Deserialize, Serialize};

pub const CHUNK_SIZE: u64 = 50;
pub const RETAINED_BIDS: u64 = 2000;
pub const DEFAULT_IDLE_SECS: u64 = 30 * 24 * 3600;

pub const STATUS_OPEN: &str = "open";
pub const STATUS_ENDED: &str = "ended";
pub const REASON_CLOSED_BY_SELLER: &str = "closed-by-seller";
pub const REASON_UNSOLD: &str = "unsold-no-bids-for-30-days";

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct LotRequest {
    pub lot_id: String,
    /// Idle period after which the lot ends unsold. Production uses 30 days.
    pub idle_timeout_secs: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct BidRequest {
    pub bidder: String,
    pub amount_usd: f64,
}

/// Queued bid, in acceptance order.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct BidEvent {
    pub bidder: String,
    pub amount_usd: f64,
    pub accepted_at_ms: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct Bid {
    pub seq: u64,
    pub bidder: String,
    pub amount_usd: f64,
    pub accepted_at_ms: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub enum Outcome {
    Accepted,
    Rejected { reason: String },
}

pub static STATUS: LazyLock<Attribute<String>> = LazyLock::new(|| Attribute::new("lot-status"));
pub static END_REASON: LazyLock<Attribute<String>> = LazyLock::new(|| Attribute::new("lot-end-reason"));
pub static END_NOTE: LazyLock<Attribute<String>> = LazyLock::new(|| Attribute::new("lot-end-note"));
pub static BID_COUNT: LazyLock<Attribute<u64>> = LazyLock::new(|| Attribute::new("lot-bid-count"));
pub static BID_CHUNKS: LazyLock<AttributeMap<Vec<Bid>>> = LazyLock::new(|| AttributeMap::new("lot-bid-chunks"));
pub static INCOMING_BIDS: LazyLock<Channel<BidEvent>> = LazyLock::new(|| Channel::new("lot-incoming-bids"));

pub const PLACE_BID: Rpc<BidRequest, Outcome> = Rpc::new("PlaceBid");
pub const END_AUCTION: Rpc<String, Outcome> = Rpc::new("EndAuction");

pub fn chunk_key(index: u64) -> String {
    format!("{index:010}")
}

pub fn chunk_index_of(seq: u64) -> u64 {
    (seq - 1) / CHUNK_SIZE
}

/// Why a bid is invalid, or `None` when it is valid.
pub fn validate_bid(bidder: &str, amount_usd: f64) -> Option<String> {
    if bidder.trim().is_empty() {
        return Some("a bid needs a bidder".to_string());
    }
    if !amount_usd.is_finite() || amount_usd <= 0.0 {
        return Some("the bid amount must be a positive number of US dollars".to_string());
    }
    None
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

#[derive(Default)]
pub struct LotFlow {
    collect_bids: CollectBids,
}

impl Flow for LotFlow {
    type StartInput = LotRequest;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.collect_bids)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&STATUS)
            .attribute(&END_REASON)
            .attribute(&END_NOTE)
            .attribute(&BID_COUNT)
            .attribute_map(&BID_CHUNKS)
            .channel(&INCOMING_BIDS)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .function(PLACE_BID, Self::place_bid)
            // The end RPC and the idle-timer end serialize on the status lock.
            .function(END_AUCTION.lock(STATUS.lock()), Self::end_auction)
    }
}

impl LotFlow {
    fn place_bid(&self, context: &mut Context, bid: BidRequest) -> HandlerResult<RpcResult<Outcome>> {
        if let Some(reason) = validate_bid(&bid.bidder, bid.amount_usd) {
            return Ok(RpcResult::new(Outcome::Rejected { reason }));
        }
        let status = STATUS.get(context)?.unwrap_or_else(|| STATUS_OPEN.to_string());
        if status != STATUS_OPEN {
            return Ok(RpcResult::new(Outcome::Rejected { reason: "the auction has ended".to_string() }));
        }
        INCOMING_BIDS.publish(
            context,
            BidEvent { bidder: bid.bidder.trim().to_string(), amount_usd: bid.amount_usd, accepted_at_ms: now_ms() },
        )?;
        Ok(RpcResult::new(Outcome::Accepted))
    }

    fn end_auction(&self, context: &mut Context, note: String) -> HandlerResult<RpcResult<Outcome>> {
        let status = STATUS.get(context)?.unwrap_or_else(|| STATUS_OPEN.to_string());
        if status != STATUS_OPEN {
            return Ok(RpcResult::new(Outcome::Rejected { reason: "the auction has already ended".to_string() }));
        }
        STATUS.set(context, STATUS_ENDED.to_string())?;
        END_REASON.set(context, REASON_CLOSED_BY_SELLER.to_string())?;
        END_NOTE.set(context, note)?;
        Ok(RpcResult::new(Outcome::Accepted))
    }
}

// dex:group group-id:bidding group-label:"Bidding"
// dex:explanation text:"Records queued bids in order, trims old bids, and ends the lot unsold after the idle period."
#[derive(Default)]
struct CollectBids;

impl Step for CollectBids {
    type Input = LotRequest;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_load_attribute_map(&BID_CHUNKS)
            .execute_lock(STATUS.lock())
    }

    fn wait_for(&self, context: &mut Context, request: Self::Input) -> HandlerResult<Wait> {
        let open = STATUS.get(context)?.map(|s| s == STATUS_OPEN).unwrap_or(true);
        if open {
            Ok(Wait::any_of([
                INCOMING_BIDS.at_least(1),
                Timer::by_duration(Duration::from_secs(request.idle_timeout_secs)),
            ]))
        } else {
            // Ended: keep recording any bid that was accepted just before the end.
            Ok(Wait::until(INCOMING_BIDS.at_least(1)))
        }
    }

    fn execute(&self, context: &mut Context, request: Self::Input) -> HandlerResult<StepDecision> {
        let mut events: Vec<BidEvent> = Vec::new();
        if context.has_any_timer_fired() {
            // A ready message wins over the Timer, so no bid is waiting: the lot was idle.
            let status = STATUS.get(context)?.unwrap_or_else(|| STATUS_OPEN.to_string());
            if status == STATUS_OPEN {
                STATUS.set(context, STATUS_ENDED.to_string())?;
                END_REASON.set(context, REASON_UNSOLD.to_string())?;
            }
        } else {
            events = INCOMING_BIDS.condition_results(context)?;
        }
        if !events.is_empty() {
            let mut count = BID_COUNT.get(context)?.unwrap_or(0);
            let mut touched: HashMap<u64, Vec<Bid>> = HashMap::new();
            for event in events {
                count += 1;
                let index = chunk_index_of(count);
                if !touched.contains_key(&index) {
                    let existing = BID_CHUNKS.get(context, &chunk_key(index))?.unwrap_or_default();
                    touched.insert(index, existing);
                }
                touched.get_mut(&index).expect("chunk loaded").push(Bid {
                    seq: count,
                    bidder: event.bidder,
                    amount_usd: event.amount_usd,
                    accepted_at_ms: event.accepted_at_ms,
                });
            }
            for (index, chunk) in touched {
                BID_CHUNKS.set(context, &chunk_key(index), chunk)?;
            }
            BID_COUNT.set(context, count)?;
            // Drop chunks lying entirely before the newest RETAINED_BIDS bids.
            if count > RETAINED_BIDS {
                let droppable_through = count - RETAINED_BIDS;
                for key in BID_CHUNKS.all_instance_keys(context)? {
                    if let Ok(index) = key.parse::<u64>() {
                        if (index + 1) * CHUNK_SIZE <= droppable_through {
                            BID_CHUNKS.delete(context, &key)?;
                        }
                    }
                }
            }
        }
        Ok(StepDecision::go_to(&CollectBids, request))
    }
}
