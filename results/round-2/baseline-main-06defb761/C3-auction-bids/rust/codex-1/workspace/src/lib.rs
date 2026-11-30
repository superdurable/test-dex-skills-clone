use dex_sdk::*;
use serde::{Deserialize, Serialize};
use std::{
    sync::LazyLock,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

const INACTIVITY: u64 = 30 * 24 * 60 * 60 * 1000;
const LIMIT: usize = 2000;
const PAGE_SIZE: usize = 50;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Bid {
    pub bidder: String,
    pub amount_cents: i64,
    pub sequence: u64,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub enum Ending {
    Seller { note: String },
    InactiveUnsold,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AuctionState {
    pub ending: Option<Ending>,
    pub last_activity: u64,
    pub next_sequence: u64,
    pub bids: Vec<Bid>,
}
impl AuctionState {
    pub fn new() -> Self {
        Self {
            ending: None,
            last_activity: now(),
            next_sequence: 1,
            bids: Vec::new(),
        }
    }
}
impl Default for AuctionState {
    fn default() -> Self {
        Self::new()
    }
}
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system clock before epoch")
        .as_millis()
        .try_into()
        .expect("clock overflow")
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct BidRequest {
    pub bidder: String,
    pub amount_cents: i64,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub enum BidResult {
    Accepted { sequence: u64 },
    Rejected { reason: String },
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PageRequest {
    pub before_sequence: Option<u64>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AuctionPage {
    pub ending: Option<Ending>,
    pub bids: Vec<Bid>,
    pub next_before_sequence: Option<u64>,
}

pub static STATE: LazyLock<Attribute<AuctionState>> =
    LazyLock::new(|| Attribute::new("auction-state"));
pub const PLACE_BID: Rpc<BidRequest, BidResult> = Rpc::new("PlaceBid");
pub const END_AUCTION: Rpc<String, bool> = Rpc::new("EndAuction");
pub const READ_AUCTION: Rpc<PageRequest, AuctionPage> = Rpc::new("ReadAuction");

#[derive(Default)]
pub struct AuctionFlow {
    timer: InactivityTimer,
    finish: FinishAuction,
}
impl Flow for AuctionFlow {
    type StartInput = ();
    fn steps(&self) -> StepList<'_, ()> {
        StepList::start(&self.timer).and(&self.finish)
    }
    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new().attribute(&STATE)
    }
    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .function(PLACE_BID.lock(STATE.lock()), Self::place_bid)
            .function(END_AUCTION.lock(STATE.lock()), Self::end_auction)
            .function(READ_AUCTION, Self::read_auction)
    }
}
impl AuctionFlow {
    fn place_bid(
        &self,
        ctx: &mut Context,
        request: BidRequest,
    ) -> HandlerResult<RpcResult<BidResult>> {
        let rejected = if request.bidder.trim().is_empty() {
            Some("bidder is required")
        } else if request.amount_cents <= 0 {
            Some("amount must be positive")
        } else {
            None
        };
        if let Some(reason) = rejected {
            return Ok(RpcResult::new(BidResult::Rejected {
                reason: reason.into(),
            }));
        }
        let mut state = STATE.get_required(ctx)?;
        if state.ending.is_some() {
            return Ok(RpcResult::new(BidResult::Rejected {
                reason: "auction has ended".into(),
            }));
        }
        if now() >= state.last_activity.saturating_add(INACTIVITY) {
            state.ending = Some(Ending::InactiveUnsold);
            STATE.set(ctx, state)?;
            return Ok(RpcResult::new(BidResult::Rejected {
                reason: "auction has ended due to inactivity".into(),
            })
            .cancel_step(&InactivityTimer)
            .then(StepMovement::to(&FinishAuction, ())));
        }
        let sequence = state.next_sequence;
        state.next_sequence += 1;
        state.last_activity = now();
        state.bids.push(Bid {
            bidder: request.bidder,
            amount_cents: request.amount_cents,
            sequence,
        });
        if state.bids.len() > LIMIT {
            state.bids.remove(0);
        }
        STATE.set(ctx, state)?;
        Ok(RpcResult::new(BidResult::Accepted { sequence }))
    }
    fn end_auction(&self, ctx: &mut Context, note: String) -> HandlerResult<RpcResult<bool>> {
        let mut state = STATE.get_required(ctx)?;
        if state.ending.is_some() {
            return Ok(RpcResult::new(false));
        }
        if now() >= state.last_activity.saturating_add(INACTIVITY) {
            state.ending = Some(Ending::InactiveUnsold);
            STATE.set(ctx, state)?;
            return Ok(RpcResult::new(false)
                .cancel_step(&InactivityTimer)
                .then(StepMovement::to(&FinishAuction, ())));
        }
        state.ending = Some(Ending::Seller { note });
        STATE.set(ctx, state)?;
        Ok(RpcResult::new(true)
            .cancel_step(&InactivityTimer)
            .then(StepMovement::to(&FinishAuction, ())))
    }
    fn read_auction(
        &self,
        ctx: &mut Context,
        request: PageRequest,
    ) -> HandlerResult<RpcResult<AuctionPage>> {
        let state = STATE.get_required(ctx)?;
        let mut matching = state
            .bids
            .iter()
            .rev()
            .filter(|b| request.before_sequence.is_none_or(|n| b.sequence < n));
        let bids: Vec<_> = matching.by_ref().take(PAGE_SIZE).cloned().collect();
        let next_before_sequence = if matching.next().is_some() {
            bids.last().map(|b| b.sequence)
        } else {
            None
        };
        Ok(RpcResult::new(AuctionPage {
            ending: state.ending,
            bids,
            next_before_sequence,
        }))
    }
}
#[derive(Default)]
struct InactivityTimer;
impl Step for InactivityTimer {
    type Input = ();
    fn wait_for(&self, ctx: &mut Context, _: ()) -> HandlerResult<Wait> {
        let state = STATE.get_required(ctx)?;
        let remaining = state
            .last_activity
            .saturating_add(INACTIVITY)
            .saturating_sub(now());
        Ok(Wait::until(Timer::by_duration(Duration::from_millis(
            remaining,
        ))))
    }
    fn options(&self) -> StepOptions<()> {
        StepOptions::new().execute_lock(STATE.lock())
    }
    fn execute(&self, ctx: &mut Context, _: ()) -> HandlerResult<StepDecision> {
        let mut state = STATE.get_required(ctx)?;
        if state.ending.is_some() {
            return Ok(StepDecision::force_complete(()));
        }
        if now() < state.last_activity.saturating_add(INACTIVITY) {
            return Ok(StepDecision::go_to(&InactivityTimer, ()));
        }
        state.ending = Some(Ending::InactiveUnsold);
        STATE.set(ctx, state)?;
        Ok(StepDecision::force_complete(()))
    }
}
#[derive(Default)]
struct FinishAuction;
impl Step for FinishAuction {
    type Input = ();
    fn execute(&self, _: &mut Context, _: ()) -> HandlerResult<StepDecision> {
        Ok(StepDecision::force_complete(()))
    }
}

pub fn registry() -> SdkResult<Registry> {
    Registry::new().register(AuctionFlow::default())
}
