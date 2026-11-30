use std::sync::LazyLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use dex_sdk::{
    Attribute, AttributeMap, Channel, Context, Flow, HandlerError, HandlerResult,
    PersistenceSchema, Rpc, RpcList, RpcResult, Step, StepDecision, StepDurability, StepList,
    StepOptions, Timer, Wait,
};
use serde::{Deserialize, Serialize};

pub(crate) const RETAINED_BIDS: u64 = 2_000;
pub(crate) const PAGE_SIZE: u64 = 50;

pub(crate) static LOT: LazyLock<Attribute<LotState>> =
    LazyLock::new(|| Attribute::new("lot-state"));
pub(crate) static BIDS: LazyLock<AttributeMap<Bid>> = LazyLock::new(|| AttributeMap::new("bids"));
static SELLER_CLOSED: LazyLock<Channel<bool>> = LazyLock::new(|| Channel::new("seller-closed"));

pub(crate) static IDLE_WINDOW_MS: LazyLock<Attribute<u64>> =
    LazyLock::new(|| Attribute::new("idle-window-ms"));

pub(crate) const PLACE_BID: Rpc<BidInput, BidResult> = Rpc::new("PlaceBid");
pub(crate) const END_AUCTION: Rpc<String, EndResult> = Rpc::new("EndAuction");
pub(crate) const LIST_BIDS: Rpc<PageQuery, BidPage> = Rpc::new("ListBids");

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(tag = "reason", rename_all = "snake_case")]
pub enum Ending {
    Seller { note: String, ended_at_ms: u64 },
    InactivityUnsold { ended_at_ms: u64 },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct LotState {
    pub started_at_ms: u64,
    pub idle_deadline_ms: u64,
    pub total_accepted_bids: u64,
    pub ending: Option<Ending>,
}

impl LotState {
    fn expired_at(&self, now: u64) -> Option<Ending> {
        (now >= self.idle_deadline_ms).then_some(Ending::InactivityUnsold {
            ended_at_ms: self.idle_deadline_ms,
        })
    }

    fn oldest_retained(&self) -> u64 {
        self.total_accepted_bids.saturating_sub(RETAINED_BIDS) + 1
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct BidInput {
    pub bidder: Option<String>,
    pub amount_usd: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct Bid {
    pub sequence: u64,
    pub bidder: String,
    pub amount_usd: String,
    pub accepted_at_ms: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum BidRejection {
    MissingBidder,
    AmountMustBePositiveDecimal,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "result", rename_all = "snake_case")]
pub enum BidResult {
    Accepted { bid: Bid },
    Invalid { reason: BidRejection },
    Ended { ending: Ending },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "result", rename_all = "snake_case")]
pub enum EndResult {
    Ended { ending: Ending },
    AlreadyEnded { ending: Ending },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(crate) struct PageQuery {
    pub(crate) before: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct BidPage {
    pub bids: Vec<Bid>,
    pub next_before: Option<u64>,
    pub cursor_expired: bool,
}

pub(crate) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system clock precedes the Unix epoch")
        .as_millis()
        .try_into()
        .expect("Unix milliseconds fit in u64")
}

impl BidInput {
    pub(crate) fn validate(&self) -> Result<&str, BidRejection> {
        let bidder = self
            .bidder
            .as_deref()
            .filter(|bidder| !bidder.trim().is_empty())
            .ok_or(BidRejection::MissingBidder)?;
        let amount = self.amount_usd.trim();
        let amount = amount.strip_prefix('+').unwrap_or(amount);
        let (whole, fraction) = amount.split_once('.').unwrap_or((amount, ""));
        let digits = whole.bytes().chain(fraction.bytes());
        if !digits.clone().all(|digit| digit.is_ascii_digit())
            || !digits.clone().any(|digit| digit != b'0')
        {
            return Err(BidRejection::AmountMustBePositiveDecimal);
        }
        Ok(bidder)
    }
}

#[derive(Default)]
pub struct AuctionFlow {
    wait_for_inactivity: WaitForInactivity,
}

impl Flow for AuctionFlow {
    type StartInput = ();

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.wait_for_inactivity)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&LOT)
            .attribute(&IDLE_WINDOW_MS)
            .attribute_map(&BIDS)
            .channel(&SELLER_CLOSED)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .function(PLACE_BID.lock(LOT.lock()), Self::place_bid)
            .function(END_AUCTION.lock(LOT.lock()), Self::end_auction)
            .function(LIST_BIDS, Self::list_bids)
    }
}

impl AuctionFlow {
    fn place_bid(
        &self,
        context: &mut Context,
        input: BidInput,
    ) -> HandlerResult<RpcResult<BidResult>> {
        let bidder = match input.validate() {
            Ok(bidder) => bidder,
            Err(reason) => return Ok(RpcResult::new(BidResult::Invalid { reason })),
        };

        let mut lot = LOT.get_required(context)?;
        let now = now_ms();
        if let Some(ending) = lot.ending.clone().or_else(|| lot.expired_at(now)) {
            return Ok(RpcResult::new(BidResult::Ended { ending }));
        }

        let sequence = lot.total_accepted_bids + 1;
        let bid = Bid {
            sequence,
            bidder: bidder.to_owned(),
            amount_usd: input.amount_usd.trim().to_owned(),
            accepted_at_ms: now,
        };
        BIDS.set(context, &sequence.to_string(), bid.clone())?;
        if sequence > RETAINED_BIDS {
            BIDS.delete(context, &(sequence - RETAINED_BIDS).to_string())?;
        }
        lot.total_accepted_bids = sequence;
        lot.idle_deadline_ms = now + IDLE_WINDOW_MS.get_required(context)?;
        LOT.set(context, lot)?;
        Ok(RpcResult::new(BidResult::Accepted { bid }))
    }

    fn end_auction(
        &self,
        context: &mut Context,
        note: String,
    ) -> HandlerResult<RpcResult<EndResult>> {
        let mut lot = LOT.get_required(context)?;
        let now = now_ms();
        if let Some(ending) = lot.ending.clone().or_else(|| lot.expired_at(now)) {
            return Ok(RpcResult::new(EndResult::AlreadyEnded { ending }));
        }

        let ending = Ending::Seller {
            note,
            ended_at_ms: now,
        };
        lot.ending = Some(ending.clone());
        LOT.set(context, lot)?;
        SELLER_CLOSED.publish(context, true)?;
        Ok(RpcResult::new(EndResult::Ended { ending }))
    }

    fn list_bids(
        &self,
        context: &mut Context,
        query: PageQuery,
    ) -> HandlerResult<RpcResult<BidPage>> {
        let lot = LOT.get_required(context)?;
        let newest = query.before.saturating_sub(1);
        if query.before == 0 || newest > lot.total_accepted_bids {
            return Err(HandlerError::new(
                "InvalidCursor",
                "bid cursor is outside the lot's range",
            ));
        }

        let oldest_retained = lot.oldest_retained();
        let oldest = oldest_retained.max(query.before.saturating_sub(PAGE_SIZE));
        let mut bids = Vec::new();
        for sequence in (oldest..=newest).rev() {
            let bid = BIDS.get(context, &sequence.to_string())?.ok_or_else(|| {
                HandlerError::new("MissingBid", format!("retained bid {sequence} is missing"))
            })?;
            bids.push(bid);
        }

        Ok(RpcResult::new(BidPage {
            bids,
            next_before: (oldest > oldest_retained && oldest <= newest).then_some(oldest),
            cursor_expired: newest > 0 && newest < oldest_retained,
        }))
    }
}

// dex:group group-id:auction-lifecycle group-label:"Auction lifecycle"
// dex:explanation text:"Waits for seller closure or the current inactivity deadline."
#[derive(Default)]
struct WaitForInactivity;

impl Step for WaitForInactivity {
    type Input = ();

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_lock(LOT.lock())
            .wait_for_durability(StepDurability::Sync)
            .execute_durability(StepDurability::Sync)
    }

    fn wait_for(&self, context: &mut Context, _: Self::Input) -> HandlerResult<Wait> {
        let lot = LOT.get_required(context)?;
        let remaining_ms = lot.idle_deadline_ms.saturating_sub(now_ms());
        if lot.ending.is_some() || remaining_ms == 0 {
            return Ok(Wait::skip_immediately());
        }
        Ok(Wait::any_of([
            SELLER_CLOSED.for_one(),
            Timer::by_duration(Duration::from_secs(remaining_ms.div_ceil(1_000)))
                .with_id("inactivity"),
        ]))
    }

    fn execute(&self, context: &mut Context, _: Self::Input) -> HandlerResult<StepDecision> {
        let mut lot = LOT.get_required(context)?;
        if let Some(ending) = lot.ending {
            return Ok(StepDecision::graceful_complete(ending));
        }
        if let Some(ending) = lot.expired_at(now_ms()) {
            lot.ending = Some(ending.clone());
            LOT.set(context, lot)?;
            return Ok(StepDecision::graceful_complete(ending));
        }
        Ok(StepDecision::go_to(&WaitForInactivity, ()))
    }
}
