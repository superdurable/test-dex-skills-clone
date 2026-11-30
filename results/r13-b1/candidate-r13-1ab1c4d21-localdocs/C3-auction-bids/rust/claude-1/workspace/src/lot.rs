//! The auction lot Flow.
//!
//! Design: bids and the seller's end request are published (lock-free, so concurrent bidders never
//! conflict) to one FIFO Channel. A single long-lived Step drains the Channel in batches, assigns
//! each bid its sequence number (= acceptance order), appends it to a chunked AttributeMap that
//! keeps only the newest ~2000 bids, and races a durable idle Timer that is re-armed on each pass.
//! The Flow only closes through `force_complete_if_channels_empty`, so a bid whose RPC succeeded is
//! always either recorded or refused as "closed" - never lost.
use dex_sdk::*;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::LazyLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const PAGE_SIZE: u64 = 50;
pub const RETAIN_BIDS: u64 = 2000;
pub const DEFAULT_IDLE_SECS: u64 = 30 * 24 * 3600;
const MAX_BATCH: usize = 500;

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct LotSpec {
    pub title: String,
    /// Seconds without a bid before the lot ends unsold. Defaults to 30 days.
    #[serde(default)]
    pub idle_timeout_secs: Option<u64>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub enum LotStatus {
    Open,
    EndedBySeller,
    Unsold,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Bid {
    pub seq: u64,
    pub bidder: String,
    pub amount_cents: i64,
    pub accepted_at_ms: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub enum LotEvent {
    Bid { bidder: String, amount_cents: i64, at_ms: u64 },
    End { note: String },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct BidInput {
    pub bidder: String,
    pub amount_cents: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Receipt {
    pub accepted: bool,
    pub reason: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct ViewRequest {
    /// Return bids with seq < before_seq; None = newest page.
    pub before_seq: Option<u64>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct LotView {
    pub status: LotStatus,
    pub closing_note: Option<String>,
    pub total_bids_accepted: u64,
    /// Newest first, at most 50.
    pub bids: Vec<Bid>,
    /// Pass as `before_seq` for the next older page; None when no older bid is retained.
    pub next_before_seq: Option<u64>,
}

pub static STATUS: LazyLock<Attribute<LotStatus>> = LazyLock::new(|| Attribute::new("lot-status"));
pub static CLOSING_NOTE: LazyLock<Attribute<String>> = LazyLock::new(|| Attribute::new("closing-note"));
pub static NEXT_SEQ: LazyLock<Attribute<u64>> = LazyLock::new(|| Attribute::new("next-seq"));
pub static BID_CHUNKS: LazyLock<AttributeMap<Vec<Bid>>> =
    LazyLock::new(|| AttributeMap::new("bid-chunks"));
pub static EVENTS: LazyLock<Channel<LotEvent>> = LazyLock::new(|| Channel::new("lot-events"));

pub const SUBMIT_BID: Rpc<BidInput, Receipt> = Rpc::new("SubmitBid");
pub const END_AUCTION: Rpc<String, Receipt> = Rpc::new("EndAuction");
pub const GET_LOT_VIEW: Rpc<ViewRequest, LotView> = Rpc::new("GetLotView");

/// Validation shared by the controller (fast refusal) and the RPC (authoritative).
pub fn validate_bid(bidder: &str, amount_cents: i64) -> Result<(), String> {
    if bidder.trim().is_empty() {
        return Err("bid has no bidder".into());
    }
    if amount_cents <= 0 {
        return Err("bid amount must be positive".into());
    }
    Ok(())
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn chunk_key(seq: u64) -> String {
    format!("c{:012}", seq / PAGE_SIZE)
}

fn chunk_index(key: &str) -> Option<u64> {
    key.strip_prefix('c')?.parse().ok()
}

#[derive(Default)]
pub struct LotFlow {
    drain: DrainLotEvents,
}

impl Flow for LotFlow {
    type StartInput = LotSpec;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.drain)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&STATUS)
            .attribute(&CLOSING_NOTE)
            .attribute(&NEXT_SEQ)
            .attribute_map(&BID_CHUNKS)
            .channel(&EVENTS)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .function(SUBMIT_BID, Self::submit_bid)
            .function(END_AUCTION, Self::end_auction)
            .function(GET_LOT_VIEW.load_attribute_map(&BID_CHUNKS), Self::get_lot_view)
    }
}

impl LotFlow {
    // No locks: publishing only appends, so simultaneous bidders never conflict.
    fn submit_bid(&self, ctx: &mut Context, bid: BidInput) -> HandlerResult<RpcResult<Receipt>> {
        if let Err(reason) = validate_bid(&bid.bidder, bid.amount_cents) {
            return Ok(RpcResult::new(Receipt { accepted: false, reason: Some(reason) }));
        }
        if STATUS.get(ctx)?.unwrap_or(LotStatus::Open) == LotStatus::EndedBySeller {
            return Ok(RpcResult::new(Receipt { accepted: false, reason: Some("auction has ended".into()) }));
        }
        EVENTS.publish(
            ctx,
            LotEvent::Bid { bidder: bid.bidder.trim().to_string(), amount_cents: bid.amount_cents, at_ms: now_ms() },
        )?;
        Ok(RpcResult::new(Receipt { accepted: true, reason: None }))
    }

    fn end_auction(&self, ctx: &mut Context, note: String) -> HandlerResult<RpcResult<Receipt>> {
        if STATUS.get(ctx)?.unwrap_or(LotStatus::Open) == LotStatus::EndedBySeller {
            return Ok(RpcResult::new(Receipt { accepted: false, reason: Some("auction has already ended".into()) }));
        }
        EVENTS.publish(ctx, LotEvent::End { note })?;
        Ok(RpcResult::new(Receipt { accepted: true, reason: None }))
    }

    fn get_lot_view(&self, ctx: &mut Context, req: ViewRequest) -> HandlerResult<RpcResult<LotView>> {
        let status = STATUS.get(ctx)?.unwrap_or(LotStatus::Open);
        let total = NEXT_SEQ.get(ctx)?.unwrap_or(0);
        let floor = BID_CHUNKS
            .all_instance_keys(ctx)?
            .iter()
            .filter_map(|k| chunk_index(k))
            .min()
            .map(|n| n * PAGE_SIZE)
            .unwrap_or(total);
        let end = req.before_seq.unwrap_or(total).min(total);
        let start = end.saturating_sub(PAGE_SIZE).max(floor);
        let mut bids = Vec::new();
        let mut cache: HashMap<String, Vec<Bid>> = HashMap::new();
        for seq in (start..end).rev() {
            let key = chunk_key(seq);
            if !cache.contains_key(&key) {
                cache.insert(key.clone(), BID_CHUNKS.get(ctx, &key)?.unwrap_or_default());
            }
            if let Some(b) = cache[&key].iter().find(|b| b.seq == seq) {
                bids.push(b.clone());
            }
        }
        Ok(RpcResult::new(LotView {
            status,
            closing_note: CLOSING_NOTE.get(ctx)?,
            total_bids_accepted: total,
            bids,
            next_before_seq: if start > floor { Some(start) } else { None },
        }))
    }
}

// dex:group group-id:lot-events group-label:"Lot events"
// dex:explanation text:"Records bids in acceptance order, handles the seller's end and the idle timeout."
#[derive(Default)]
struct DrainLotEvents;

impl Step for DrainLotEvents {
    type Input = LotSpec;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_load_attribute_map(&BID_CHUNKS)
            .execute_load_channel(&EVENTS)
    }

    fn wait_for(&self, _ctx: &mut Context, spec: Self::Input) -> HandlerResult<Wait> {
        let idle = spec.idle_timeout_secs.unwrap_or(DEFAULT_IDLE_SECS).max(1);
        // The Timer is re-armed on every pass, so each bid restarts the idle period.
        Ok(Wait::any_of([
            EVENTS.range(Some(1), Some(MAX_BATCH)),
            Timer::by_duration(Duration::from_secs(idle)),
        ]))
    }

    fn execute(&self, ctx: &mut Context, spec: Self::Input) -> HandlerResult<StepDecision> {
        let again = || StepMovement::to(&DrainLotEvents, spec.clone());
        let mut status = STATUS.get(ctx)?.unwrap_or(LotStatus::Open);
        let timer_fired = ctx.has_any_timer_fired();

        if !timer_fired {
            let batch = EVENTS.condition_results(ctx)?;
            let mut next_seq = NEXT_SEQ.get(ctx)?.unwrap_or(0);
            let mut chunks: HashMap<String, Vec<Bid>> = HashMap::new();
            for event in batch {
                match event {
                    LotEvent::Bid { bidder, amount_cents, at_ms } => {
                        let key = chunk_key(next_seq);
                        if !chunks.contains_key(&key) {
                            chunks.insert(key.clone(), BID_CHUNKS.get(ctx, &key)?.unwrap_or_default());
                        }
                        chunks.get_mut(&key).unwrap().push(Bid { seq: next_seq, bidder, amount_cents, accepted_at_ms: at_ms });
                        next_seq += 1;
                        if status == LotStatus::Unsold {
                            status = LotStatus::Open; // a late bid beat the unsold close
                        }
                    }
                    LotEvent::End { note } => {
                        if status != LotStatus::EndedBySeller {
                            status = LotStatus::EndedBySeller;
                            CLOSING_NOTE.set(ctx, note)?;
                        }
                    }
                }
            }
            for (key, bids) in chunks {
                BID_CHUNKS.set(ctx, &key, bids)?;
            }
            NEXT_SEQ.set(ctx, next_seq)?;
            // Drop chunks that lie wholly below the newest RETAIN_BIDS bids.
            let cutoff = next_seq.saturating_sub(RETAIN_BIDS) / PAGE_SIZE;
            for key in BID_CHUNKS.all_instance_keys(ctx)? {
                if chunk_index(&key).is_some_and(|n| n < cutoff) {
                    BID_CHUNKS.delete(ctx, &key)?;
                }
            }
            STATUS.set(ctx, status)?;
        } else if status == LotStatus::Open {
            // Timer won over any queued bid; only end unsold when nothing is waiting.
            if EVENTS.size(ctx)? > 0 {
                return Ok(StepDecision::go_to_many([again()]));
            }
            status = LotStatus::Unsold;
            STATUS.set(ctx, status)?;
        }

        match status {
            LotStatus::Open => Ok(StepDecision::go_to_many([again()])),
            // Close only if no event is pending; otherwise keep draining so nothing accepted is lost.
            LotStatus::EndedBySeller => Ok(StepDecision::force_complete_if_channels_empty(
                "ended".to_string(), again(), [EVENTS.when_empty()])),
            LotStatus::Unsold => Ok(StepDecision::force_complete_if_channels_empty(
                "unsold".to_string(), again(), [EVENTS.when_empty()])),
        }
    }
}
