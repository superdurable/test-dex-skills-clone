use std::sync::LazyLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use dex_sdk::{
    Attribute, AttributeMap, Channel, Context, Flow, HandlerError, HandlerResult,
    PersistenceSchema, Rpc, RpcList, RpcResult, Step, StepDecision, StepList, StepOptions, Timer,
    Wait,
};
use serde::{Deserialize, Serialize};

pub(crate) const IDLE_PERIOD_MS: u64 = 30 * 24 * 60 * 60 * 1_000;
pub(crate) const RETAINED_BIDS: u64 = 2_000;
pub(crate) const PAGE_SIZE: u64 = 50;

pub(crate) static STATE: LazyLock<Attribute<AuctionState>> =
    LazyLock::new(|| Attribute::new("auction-state").writes_require_lock());
pub(crate) static BIDS: LazyLock<AttributeMap<Bid>> =
    LazyLock::new(|| AttributeMap::new("accepted-bids").writes_require_attribute_lock(&STATE));
static SELLER_CLOSED: LazyLock<Channel<bool>> =
    LazyLock::new(|| Channel::new("seller-closed").publishes_require_attribute_lock(&STATE));

pub(crate) const PLACE_BID: Rpc<BidRequest, BidReply> = Rpc::new("PlaceBid");
pub(crate) const CLOSE_AUCTION: Rpc<String, CloseReply> = Rpc::new("CloseAuction");
pub(crate) const GET_STATUS: Rpc<(), Status> = Rpc::new("GetAuctionStatus");
pub(crate) const GET_BIDS: Rpc<u64, BidPage> = Rpc::new("GetBidPage");

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct OpenAuction {}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct BidRequest {
    pub bidder: Option<String>,
    pub amount_cents: i64,
}

impl BidRequest {
    pub fn rejection(&self) -> Option<&'static str> {
        if self
            .bidder
            .as_deref()
            .is_none_or(|bidder| bidder.trim().is_empty())
        {
            return Some("A bidder is required.");
        }
        if self.amount_cents <= 0 {
            return Some("The bid amount must be positive.");
        }
        None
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
pub enum BidReply {
    Accepted { bid: Bid },
    Refused { reason: String },
    AuctionEnded { outcome: Outcome },
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(tag = "reason", rename_all = "snake_case")]
pub enum Outcome {
    SellerClosed { note: String, ended_at_ms: u64 },
    InactivityUnsold { ended_at_ms: u64 },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "result", rename_all = "snake_case")]
pub enum CloseReply {
    Closed { outcome: Outcome },
    AlreadyEnded { outcome: Outcome },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum Status {
    Open {
        total_accepted: u64,
        idle_deadline_ms: u64,
    },
    Ended {
        total_accepted: u64,
        outcome: Outcome,
    },
}

impl Status {
    pub fn total_accepted(&self) -> u64 {
        match self {
            Self::Open { total_accepted, .. } | Self::Ended { total_accepted, .. } => {
                *total_accepted
            }
        }
    }

    pub(crate) fn into_outcome(self) -> Option<Outcome> {
        match self {
            Self::Open { .. } => None,
            Self::Ended { outcome, .. } => Some(outcome),
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct BidPage {
    pub bids: Vec<Bid>,
    pub next_before: Option<u64>,
    pub oldest_retained_sequence: Option<u64>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(crate) struct AuctionState {
    idle_period_ms: u64,
    next_idle_deadline_ms: Option<u64>,
    total_accepted: u64,
    outcome: Option<Outcome>,
}

impl AuctionState {
    pub(crate) fn new(idle_period_ms: u64) -> Self {
        Self {
            idle_period_ms,
            next_idle_deadline_ms: None,
            total_accepted: 0,
            outcome: None,
        }
    }

    fn idle_deadline(&self, context: &Context) -> u64 {
        self.next_idle_deadline_ms
            .unwrap_or_else(|| unix_ms(context.flow_started_at()) + self.idle_period_ms)
    }

    fn status(&self, context: &Context, now: u64) -> Status {
        let deadline = self.idle_deadline(context);
        let outcome = self.outcome.clone().or_else(|| {
            (now >= deadline).then_some(Outcome::InactivityUnsold {
                ended_at_ms: deadline,
            })
        });
        match outcome {
            Some(outcome) => Status::Ended {
                total_accepted: self.total_accepted,
                outcome,
            },
            None => Status::Open {
                total_accepted: self.total_accepted,
                idle_deadline_ms: deadline,
            },
        }
    }
}

fn unix_ms(time: SystemTime) -> u64 {
    time.duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn now_ms() -> u64 {
    unix_ms(SystemTime::now())
}

#[derive(Default)]
pub(crate) struct AuctionFlow {
    await_close: AwaitClose,
}

impl Flow for AuctionFlow {
    type StartInput = OpenAuction;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.await_close)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&STATE)
            .attribute_map(&BIDS)
            .channel(&SELLER_CLOSED)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .function(
                PLACE_BID
                    .lock(STATE.lock())
                    .lock_wait(Duration::from_secs(10)),
                Self::place_bid,
            )
            .function(
                CLOSE_AUCTION
                    .lock(STATE.lock())
                    .lock_wait(Duration::from_secs(10)),
                Self::close,
            )
            .function_without_input(GET_STATUS, Self::get_status)
            .function(GET_BIDS, Self::get_bids)
    }
}

impl AuctionFlow {
    fn place_bid(
        &self,
        context: &mut Context,
        request: BidRequest,
    ) -> HandlerResult<RpcResult<BidReply>> {
        if let Some(reason) = request.rejection() {
            return Ok(RpcResult::new(BidReply::Refused {
                reason: reason.into(),
            }));
        }
        let mut state = STATE.get_required(context)?;
        let now = now_ms();
        if let Some(outcome) = state.status(context, now).into_outcome() {
            return Ok(RpcResult::new(BidReply::AuctionEnded { outcome }));
        }

        let sequence = state.total_accepted + 1;
        let bid = Bid {
            sequence,
            bidder: request.bidder.unwrap_or_default(),
            amount_cents: request.amount_cents,
            accepted_at_ms: now,
        };
        BIDS.set(context, &sequence.to_string(), bid.clone())?;
        if sequence > RETAINED_BIDS {
            BIDS.delete(context, &(sequence - RETAINED_BIDS).to_string())?;
        }
        state.total_accepted = sequence;
        state.next_idle_deadline_ms = Some(now + state.idle_period_ms);
        STATE.set(context, state)?;
        Ok(RpcResult::new(BidReply::Accepted { bid }))
    }

    fn close(&self, context: &mut Context, note: String) -> HandlerResult<RpcResult<CloseReply>> {
        let mut state = STATE.get_required(context)?;
        let now = now_ms();
        if let Some(outcome) = state.status(context, now).into_outcome() {
            return Ok(RpcResult::new(CloseReply::AlreadyEnded { outcome }));
        }

        let outcome = Outcome::SellerClosed {
            note,
            ended_at_ms: now,
        };
        state.outcome = Some(outcome.clone());
        STATE.set(context, state)?;
        SELLER_CLOSED.publish(context, true)?;
        Ok(RpcResult::new(CloseReply::Closed { outcome }))
    }

    fn get_status(&self, context: &mut Context) -> HandlerResult<RpcResult<Status>> {
        Ok(RpcResult::new(
            STATE.get_required(context)?.status(context, now_ms()),
        ))
    }

    fn get_bids(&self, context: &mut Context, through: u64) -> HandlerResult<RpcResult<BidPage>> {
        let total = STATE.get_required(context)?.total_accepted;
        let oldest = total.saturating_sub(RETAINED_BIDS - 1).max(1);
        let lowest = page_start(through).max(oldest);
        let highest = through.min(total);
        let mut bids = Vec::new();
        for sequence in (lowest..=highest).rev() {
            let bid = BIDS.get(context, &sequence.to_string())?.ok_or_else(|| {
                HandlerError::new("MissingBid", format!("Retained bid {sequence} is missing"))
            })?;
            bids.push(bid);
        }
        let next_before = (!bids.is_empty() && lowest > oldest).then_some(lowest);
        Ok(RpcResult::new(BidPage {
            bids,
            next_before,
            oldest_retained_sequence: (total > 0).then_some(oldest),
        }))
    }
}

pub(crate) fn page_start(through: u64) -> u64 {
    through.saturating_sub(PAGE_SIZE - 1).max(1)
}

// dex:group group-id:auction group-label:"Auction"
// dex:explanation text:"Wait for seller closure or the inactivity deadline and finish the auction."
#[derive(Default)]
struct AwaitClose;

impl Step for AwaitClose {
    type Input = OpenAuction;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_lock(STATE.lock())
    }

    fn wait_for(&self, context: &mut Context, _: Self::Input) -> HandlerResult<Wait> {
        let state = STATE.get_required(context)?;
        let remaining_ms = state.idle_deadline(context).saturating_sub(now_ms());
        let delay = Duration::from_secs(remaining_ms.div_ceil(1_000).max(1));
        Ok(Wait::any_of([
            SELLER_CLOSED.for_one(),
            Timer::by_duration(delay),
        ]))
    }

    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        let mut state = STATE.get_required(context)?;
        if let Some(outcome) = state.status(context, now_ms()).into_outcome() {
            state.outcome = Some(outcome.clone());
            STATE.set(context, state)?;
            return Ok(StepDecision::force_complete(outcome));
        }

        // A bid moved the deadline while the previous timer was waiting.
        Ok(StepDecision::go_to(&AwaitClose, input))
    }
}
