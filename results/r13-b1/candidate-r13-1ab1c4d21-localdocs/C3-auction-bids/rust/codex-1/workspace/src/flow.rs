use std::sync::LazyLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use dex_sdk::{
    Attribute, AttributeMap, Channel, Context, Flow, HandlerError, HandlerResult,
    PersistenceSchema, Rpc, RpcList, RpcResult, Step, StepDecision, StepList, StepOptions, Timer,
    Wait,
};
use serde::{Deserialize, Serialize};

pub(crate) const IDLE_WINDOW: Duration = Duration::from_secs(30 * 24 * 60 * 60);
const RETAINED_BIDS: u64 = 2_000;
pub(crate) const PAGE_SIZE: u64 = 50;
const MAX_BIDDER_BYTES: usize = 1024;

pub(crate) static STATE: LazyLock<Attribute<LotState>> =
    LazyLock::new(|| Attribute::new("lot-state"));
pub(crate) static BIDS: LazyLock<AttributeMap<Bid>> = LazyLock::new(|| AttributeMap::new("bids"));
static LOT_ENDED: LazyLock<Channel<bool>> = LazyLock::new(|| Channel::new("lot-ended"));

pub(crate) const PLACE_BID: Rpc<BidInput, BidResult> = Rpc::new("PlaceBid");
pub(crate) const END_AUCTION: Rpc<String, CloseResult> = Rpc::new("EndAuction");
pub(crate) const READ_BIDS: Rpc<u64, BidPage> = Rpc::new("ReadBids");

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct BidInput {
    pub bidder: Option<String>,
    pub amount_cents: i64,
}

impl BidInput {
    pub(crate) fn invalid_reason(&self) -> Option<&'static str> {
        let bidder = self.bidder.as_deref().unwrap_or_default();
        if bidder.trim().is_empty() {
            Some("a bidder is required")
        } else if self.amount_cents <= 0 {
            Some("the amount must be positive")
        } else if bidder.len() > MAX_BIDDER_BYTES {
            Some("the bidder ID must fit in 1,024 UTF-8 bytes")
        } else {
            None
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Bid {
    pub sequence: u64,
    pub bidder: String,
    pub amount_cents: i64,
    pub accepted_at_ms: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "result", rename_all = "snake_case")]
pub enum BidResult {
    Invalid { reason: String },
    Accepted { bid: Bid },
    Ended { ending: Ending },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "result", rename_all = "snake_case")]
pub enum CloseResult {
    Closed { ending: Ending },
    AlreadyEnded { ending: Ending },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "reason", rename_all = "snake_case")]
pub enum Ending {
    Seller { note: String, ended_at_ms: u64 },
    InactivityUnsold { ended_at_ms: u64 },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum AuctionStatus {
    Open {
        accepted_bids: u64,
        idle_deadline_ms: u64,
    },
    Ended {
        accepted_bids: u64,
        ending: Ending,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct BidPage {
    pub bids: Vec<Bid>,
    pub next_before: Option<u64>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(crate) struct LotState {
    pub(crate) accepted_bids: u64,
    idle_window_ms: u64,
    idle_deadline_ms: u64,
    ending: Option<Ending>,
}

impl LotState {
    pub(crate) fn open(idle_window: Duration) -> Self {
        let idle_window_ms = idle_window.as_millis() as u64;
        Self {
            accepted_bids: 0,
            idle_window_ms,
            idle_deadline_ms: now_ms() + idle_window_ms,
            ending: None,
        }
    }

    fn ending_at(&self, now: u64) -> Option<Ending> {
        self.ending.clone().or_else(|| {
            (now >= self.idle_deadline_ms).then_some(Ending::InactivityUnsold {
                ended_at_ms: self.idle_deadline_ms,
            })
        })
    }

    pub(crate) fn status(self) -> AuctionStatus {
        match self.ending {
            Some(ending) => AuctionStatus::Ended {
                accepted_bids: self.accepted_bids,
                ending,
            },
            None => AuctionStatus::Open {
                accepted_bids: self.accepted_bids,
                idle_deadline_ms: self.idle_deadline_ms,
            },
        }
    }

    fn end_from_rpc(mut self, context: &mut Context, ending: Ending) -> HandlerResult<()> {
        if self.ending.is_none() {
            self.ending = Some(ending);
            STATE.set(context, self)?;
            LOT_ENDED.publish(context, true)?;
        }
        Ok(())
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system time precedes the Unix epoch")
        .as_millis() as u64
}

#[derive(Default)]
pub(crate) struct Auction {
    await_inactivity: AwaitInactivity,
}

impl Flow for Auction {
    type StartInput = ();

    fn steps(&self) -> StepList<'_, ()> {
        StepList::start(&self.await_inactivity)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&STATE)
            .attribute_map(&BIDS)
            .channel(&LOT_ENDED)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .function(PLACE_BID.lock(STATE.lock()), Self::place_bid)
            .function(END_AUCTION.lock(STATE.lock()), Self::end_auction)
            .function(READ_BIDS, Self::read_bids)
    }
}

impl Auction {
    fn place_bid(
        &self,
        context: &mut Context,
        input: BidInput,
    ) -> HandlerResult<RpcResult<BidResult>> {
        if let Some(reason) = input.invalid_reason() {
            return Ok(RpcResult::new(BidResult::Invalid {
                reason: reason.into(),
            }));
        }

        let mut state = STATE.get_required(context)?;
        let accepted_at_ms = now_ms();
        if let Some(ending) = state.ending_at(accepted_at_ms) {
            state.end_from_rpc(context, ending.clone())?;
            return Ok(RpcResult::new(BidResult::Ended { ending }));
        }

        let sequence = state.accepted_bids.checked_add(1).ok_or_else(|| {
            HandlerError::new(
                "BidSequenceExhausted",
                "the bid sequence has reached its limit",
            )
        })?;
        let bid = Bid {
            sequence,
            bidder: input.bidder.expect("validated bidder"),
            amount_cents: input.amount_cents,
            accepted_at_ms,
        };
        BIDS.set(context, &sequence.to_string(), bid.clone())?;
        if sequence > RETAINED_BIDS {
            BIDS.delete(context, &(sequence - RETAINED_BIDS).to_string())?;
        }
        state.accepted_bids = sequence;
        state.idle_deadline_ms = accepted_at_ms + state.idle_window_ms;
        STATE.set(context, state)?;
        Ok(RpcResult::new(BidResult::Accepted { bid }))
    }

    fn end_auction(
        &self,
        context: &mut Context,
        note: String,
    ) -> HandlerResult<RpcResult<CloseResult>> {
        let state = STATE.get_required(context)?;
        let ended_at_ms = now_ms();
        if let Some(ending) = state.ending_at(ended_at_ms) {
            state.end_from_rpc(context, ending.clone())?;
            return Ok(RpcResult::new(CloseResult::AlreadyEnded { ending }));
        }
        let ending = Ending::Seller { note, ended_at_ms };
        state.end_from_rpc(context, ending.clone())?;
        Ok(RpcResult::new(CloseResult::Closed { ending }))
    }

    fn read_bids(&self, context: &mut Context, upper: u64) -> HandlerResult<RpcResult<BidPage>> {
        let state = STATE.get_required(context)?;
        let oldest = state.accepted_bids.saturating_sub(RETAINED_BIDS) + 1;
        let lower = oldest.max(upper.saturating_sub(PAGE_SIZE - 1));
        let bids = (lower..=upper)
            .rev()
            .map(|sequence| BIDS.get_required(context, &sequence.to_string()))
            .collect::<HandlerResult<Vec<_>>>()?;
        let next_before = (lower > oldest && !bids.is_empty()).then_some(lower);
        Ok(RpcResult::new(BidPage { bids, next_before }))
    }
}

// dex:group group-id:auction group-label:"Auction"
// dex:explanation text:"Wait for seller closure or end the lot after the current inactivity deadline."
#[derive(Default)]
struct AwaitInactivity;

impl Step for AwaitInactivity {
    type Input = ();

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_lock(STATE.lock())
    }

    fn wait_for(&self, context: &mut Context, (): ()) -> HandlerResult<Wait> {
        let state = STATE.get_required(context)?;
        let remaining_ms = state.idle_deadline_ms.saturating_sub(now_ms());
        // Dex timers use whole seconds. Round up so a timer cannot fire early due to rounding.
        let remaining = Duration::from_secs(remaining_ms.div_ceil(1_000));
        Ok(Wait::any_of([
            LOT_ENDED.for_one(),
            Timer::by_duration(remaining),
        ]))
    }

    fn execute(&self, context: &mut Context, (): ()) -> HandlerResult<StepDecision> {
        let mut state = STATE.get_required(context)?;
        // A bid can move the deadline between WaitFor and Execute.
        if let Some(ending) = state.ending_at(now_ms()) {
            if state.ending.is_none() {
                state.ending = Some(ending.clone());
                STATE.set(context, state)?;
            }
            return Ok(StepDecision::graceful_complete(ending));
        }
        Ok(StepDecision::go_to(&AwaitInactivity, ()))
    }
}
