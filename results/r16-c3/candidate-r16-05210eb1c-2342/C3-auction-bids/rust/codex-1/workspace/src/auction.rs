use std::sync::LazyLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use dex_sdk::{
    Attribute, AttributeMap, Context, Flow, HandlerError, HandlerResult, PersistenceSchema, Rpc,
    RpcList, RpcResult, Step, StepDecision, StepList, StepMovement, StepOptions, Timer, Wait,
};
use serde::{Deserialize, Serialize};

pub const INACTIVITY: Duration = Duration::from_secs(30 * 24 * 60 * 60);
pub const PAGE_SIZE: u64 = 50;
const RETAINED_BIDS: u64 = 2_000;
const TIMER_ID: &str = "inactivity";

pub(crate) static AUCTION: LazyLock<Attribute<AuctionState>> =
    LazyLock::new(|| Attribute::new("auction"));
pub(crate) static BIDS: LazyLock<AttributeMap<Bid>> = LazyLock::new(|| AttributeMap::new("bids"));

pub const PLACE_BID: Rpc<BidRequest, BidReply> = Rpc::new("PlaceBid");
pub const CLOSE_AUCTION: Rpc<String, CloseReply> = Rpc::new("CloseAuction");
pub const GET_STATUS: Rpc<(), AuctionStatus> = Rpc::new("GetStatus");
pub(crate) const LIST_BIDS: Rpc<u64, BidPage> = Rpc::new("ListBids");

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct BidRequest {
    pub bidder: Option<String>,
    pub amount_cents: Option<i64>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Bid {
    pub sequence: u64,
    pub bidder: String,
    pub amount_cents: i64,
    pub accepted_at_ms: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(tag = "reason", rename_all = "snake_case")]
pub enum Ending {
    SellerClosed { note: String, ended_at_ms: u64 },
    InactivityUnsold { ended_at_ms: u64 },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum BidReply {
    Accepted { bid: Bid },
    Rejected { reason: String },
    Ended { ending: Ending },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum CloseReply {
    Closed { ending: Ending },
    AlreadyEnded { ending: Ending },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum LotStatus {
    Open { inactivity_deadline_ms: u64 },
    Ended { ending: Ending },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct AuctionStatus {
    pub accepted_count: u64,
    #[serde(flatten)]
    pub lot: LotStatus,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct BidPage {
    pub bids: Vec<Bid>,
    pub next_before: Option<u64>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(crate) struct AuctionState {
    accepted_count: u64,
    inactivity_deadline_ms: u64,
    ending: Option<Ending>,
}

impl AuctionState {
    pub(crate) fn open(inactivity_deadline_ms: u64) -> Self {
        Self {
            accepted_count: 0,
            inactivity_deadline_ms,
            ending: None,
        }
    }

    fn inactivity_ending(&self, now_ms: u64) -> Option<Ending> {
        (now_ms >= self.inactivity_deadline_ms).then_some(Ending::InactivityUnsold {
            ended_at_ms: self.inactivity_deadline_ms,
        })
    }
}

pub(crate) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub(crate) fn deadline_ms(now_ms: u64) -> u64 {
    now_ms + INACTIVITY.as_millis() as u64
}

pub(crate) fn page_start(through: u64) -> u64 {
    through.saturating_sub(PAGE_SIZE - 1).max(1)
}

impl BidRequest {
    fn validated(&self) -> Result<(&str, i64), &'static str> {
        let bidder = self.bidder.as_deref().unwrap_or_default().trim();
        if bidder.is_empty() {
            return Err("a bidder is required");
        }
        if bidder.len() > 512 {
            return Err("bidder must be at most 512 bytes");
        }
        let amount = self.amount_cents.unwrap_or_default();
        if amount <= 0 {
            return Err("amount must be positive in US cents");
        }
        Ok((bidder, amount))
    }

    pub(crate) fn rejection(&self) -> Option<BidReply> {
        self.validated().err().map(|reason| BidReply::Rejected {
            reason: reason.into(),
        })
    }
}

#[derive(Default)]
pub struct AuctionFlow {
    watch: WatchInactivity,
    finish: FinishAuction,
}

impl Flow for AuctionFlow {
    type StartInput = ();

    fn steps(&self) -> StepList<'_, ()> {
        StepList::start(&self.watch).and(&self.finish)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&AUCTION)
            .attribute_map(&BIDS)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .function(PLACE_BID.lock(AUCTION.lock()), Self::place_bid)
            .function(CLOSE_AUCTION.lock(AUCTION.lock()), Self::close_auction)
            .function_without_input(GET_STATUS, Self::get_status)
            .function(LIST_BIDS, Self::list_bids)
    }
}

impl AuctionFlow {
    fn place_bid(
        &self,
        context: &mut Context,
        request: BidRequest,
    ) -> HandlerResult<RpcResult<BidReply>> {
        let (bidder, amount_cents) = match request.validated() {
            Ok(bid) => bid,
            Err(reason) => {
                return Ok(RpcResult::new(BidReply::Rejected {
                    reason: reason.into(),
                }));
            }
        };
        let mut auction = AUCTION.get_required(context)?;
        if let Some(ending) = auction.ending {
            return Ok(RpcResult::new(BidReply::Ended { ending }));
        }

        let now = now_ms();
        if let Some(ending) = auction.inactivity_ending(now) {
            auction.ending = Some(ending.clone());
            AUCTION.set(context, auction)?;
            return Ok(
                RpcResult::new(BidReply::Ended { ending }).then(StepMovement::to(&self.finish, ()))
            );
        }

        let sequence = auction
            .accepted_count
            .checked_add(1)
            .ok_or_else(|| HandlerError::new("BidSequenceExhausted", "bid sequence exhausted"))?;
        let bid = Bid {
            sequence,
            bidder: bidder.into(),
            amount_cents,
            accepted_at_ms: now,
        };
        BIDS.set(context, &sequence.to_string(), bid.clone())?;
        if sequence > RETAINED_BIDS {
            BIDS.delete(context, &(sequence - RETAINED_BIDS).to_string())?;
        }
        auction.accepted_count = sequence;
        auction.inactivity_deadline_ms = deadline_ms(now);
        AUCTION.set(context, auction)?;
        Ok(RpcResult::new(BidReply::Accepted { bid }))
    }

    fn close_auction(
        &self,
        context: &mut Context,
        note: String,
    ) -> HandlerResult<RpcResult<CloseReply>> {
        if note.len() > 4096 {
            return Err(HandlerError::new(
                "ClosingNoteTooLong",
                "closing note must be at most 4,096 bytes",
            ));
        }
        let mut auction = AUCTION.get_required(context)?;
        if let Some(ending) = auction.ending {
            return Ok(RpcResult::new(CloseReply::AlreadyEnded { ending }));
        }

        let now = now_ms();
        let (ending, reply) = match auction.inactivity_ending(now) {
            Some(ending) => (ending.clone(), CloseReply::AlreadyEnded { ending }),
            None => {
                let ending = Ending::SellerClosed {
                    note,
                    ended_at_ms: now,
                };
                (ending.clone(), CloseReply::Closed { ending })
            }
        };
        auction.ending = Some(ending);
        AUCTION.set(context, auction)?;
        Ok(RpcResult::new(reply).then(StepMovement::to(&self.finish, ())))
    }

    fn get_status(&self, context: &mut Context) -> HandlerResult<RpcResult<AuctionStatus>> {
        let auction = AUCTION.get_required(context)?;
        let lot = match auction
            .ending
            .clone()
            .or_else(|| auction.inactivity_ending(now_ms()))
        {
            Some(ending) => LotStatus::Ended { ending },
            None => LotStatus::Open {
                inactivity_deadline_ms: auction.inactivity_deadline_ms,
            },
        };
        Ok(RpcResult::new(AuctionStatus {
            accepted_count: auction.accepted_count,
            lot,
        }))
    }

    fn list_bids(&self, context: &mut Context, through: u64) -> HandlerResult<RpcResult<BidPage>> {
        let auction = AUCTION.get_required(context)?;
        let oldest = auction
            .accepted_count
            .saturating_sub(RETAINED_BIDS - 1)
            .max(1);
        let first = page_start(through).max(oldest);
        let last = through.min(auction.accepted_count);
        let bids = (first..=last)
            .rev()
            .map(|sequence| BIDS.get_required(context, &sequence.to_string()))
            .collect::<HandlerResult<Vec<_>>>()?;
        let next_before = (first <= last && first > oldest).then_some(first);
        Ok(RpcResult::new(BidPage { bids, next_before }))
    }
}

// dex:group group-id:auction group-label:"Auction"
// dex:explanation text:"Wait for the inactivity deadline. Close unsold or wait again when a bid moved the deadline."
#[derive(Default)]
struct WatchInactivity;

impl Step for WatchInactivity {
    type Input = ();

    fn options(&self) -> StepOptions<()> {
        StepOptions::new().execute_lock(AUCTION.lock())
    }

    fn wait_for(&self, context: &mut Context, (): ()) -> HandlerResult<Wait> {
        let auction = AUCTION.get_required(context)?;
        let remaining_ms = auction.inactivity_deadline_ms.saturating_sub(now_ms());
        if auction.ending.is_some() || remaining_ms == 0 {
            return Ok(Wait::skip_immediately());
        }
        Ok(Wait::until(
            Timer::by_duration(Duration::from_millis(remaining_ms)).with_id(TIMER_ID),
        ))
    }

    fn execute(&self, context: &mut Context, (): ()) -> HandlerResult<StepDecision> {
        // A bid can move the deadline while this Step is waiting on the older one.
        let mut auction = AUCTION.get_required(context)?;
        if let Some(ending) = auction.ending {
            return Ok(StepDecision::force_complete(ending));
        }
        if let Some(ending) = auction.inactivity_ending(now_ms()) {
            auction.ending = Some(ending.clone());
            AUCTION.set(context, auction)?;
            return Ok(StepDecision::force_complete(ending));
        }
        Ok(StepDecision::go_to(&WatchInactivity, ()))
    }
}

// dex:group group-id:auction group-label:"Auction"
// dex:explanation text:"Complete the Flow after a closing RPC has committed the outcome."
#[derive(Default)]
struct FinishAuction;

impl Step for FinishAuction {
    type Input = ();

    fn execute(&self, context: &mut Context, (): ()) -> HandlerResult<StepDecision> {
        let ending = AUCTION
            .get_required(context)?
            .ending
            .ok_or_else(|| HandlerError::new("MissingEnding", "auction has no committed ending"))?;
        Ok(StepDecision::force_complete(ending))
    }
}
