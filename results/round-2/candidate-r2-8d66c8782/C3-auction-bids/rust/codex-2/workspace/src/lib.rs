use dex_sdk::*;
use serde::{Deserialize, Serialize};
use std::{sync::LazyLock, time::Duration};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Bid {
    pub bidder: String,
    pub amount_cents: i64,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub enum Outcome {
    SellerClosed { note: String },
    UnsoldInactivity,
}
#[derive(Clone, Debug, Serialize, Deserialize, Default)]
pub struct Ledger {
    pub next: u64,
    pub current: Vec<Bid>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub enum BidResponse {
    Accepted,
    Rejected(String),
}
static BIDS: LazyLock<Channel<Bid>> = LazyLock::new(|| Channel::new("bids"));
static CLOSE: LazyLock<Channel<String>> = LazyLock::new(|| Channel::new("close"));
pub static LEDGER: LazyLock<Attribute<Ledger>> = LazyLock::new(|| Attribute::new("ledger"));
pub static OUTCOME: LazyLock<Attribute<Outcome>> = LazyLock::new(|| Attribute::new("outcome"));
pub static CHUNKS: LazyLock<AttributeMap<Vec<Bid>>> = LazyLock::new(|| AttributeMap::new("chunks"));
pub const PLACE_BID: Rpc<Bid, BidResponse> = Rpc::new("PlaceBid");
pub const END_AUCTION: Rpc<String, ()> = Rpc::new("EndAuction");

#[derive(Default)]
pub struct AuctionFlow {
    track: Track,
    finish: Finish,
}
impl Flow for AuctionFlow {
    type StartInput = Option<Outcome>;
    fn steps(&self) -> StepList<'_, Option<Outcome>> {
        StepList::start(&self.track).and(&self.finish)
    }
    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .channel(&BIDS)
            .channel(&CLOSE)
            .attribute(&LEDGER)
            .attribute(&OUTCOME)
            .attribute_map(&CHUNKS)
    }
    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .function(PLACE_BID, Self::place_bid)
            .procedure(END_AUCTION, Self::end_auction)
    }
}
impl AuctionFlow {
    fn place_bid(&self, ctx: &mut Context, bid: Bid) -> HandlerResult<RpcResult<BidResponse>> {
        if bid.bidder.trim().is_empty() {
            return Ok(RpcResult::new(BidResponse::Rejected(
                "bidder is required".into(),
            )));
        }
        if bid.amount_cents <= 0 {
            return Ok(RpcResult::new(BidResponse::Rejected(
                "amount must be positive".into(),
            )));
        }
        BIDS.publish(ctx, bid)?;
        Ok(RpcResult::new(BidResponse::Accepted))
    }
    fn end_auction(&self, ctx: &mut Context, note: String) -> HandlerResult<()> {
        CLOSE.publish(ctx, note)
    }
}

// dex:group Auction
// dex:explanation Record bids in acceptance order and restart the inactivity timer.
#[derive(Default)]
struct Track;
impl Step for Track {
    type Input = Option<Outcome>;
    fn options(&self) -> StepOptions<Option<Outcome>> {
        StepOptions::new().execute_load_attribute_map(&CHUNKS)
    }
    fn wait_for(&self, _: &mut Context, _: Option<Outcome>) -> HandlerResult<Wait> {
        Ok(Wait::any_of([
            BIDS.for_one(),
            CLOSE.for_one(),
            Timer::by_duration(Duration::from_secs(30 * 24 * 3600)).with_id("inactivity"),
        ]))
    }
    fn execute(&self, ctx: &mut Context, closing: Option<Outcome>) -> HandlerResult<StepDecision> {
        let bids = BIDS.condition_results(ctx)?;
        if let Some(bid) = bids.into_iter().next() {
            let mut ledger = LEDGER.get(ctx)?.unwrap_or_default();
            ledger.current.push(bid);
            ledger.next += 1;
            if ledger.current.len() == 50 {
                let chunk = (ledger.next / 50) - 1;
                CHUNKS.set(ctx, &chunk.to_string(), std::mem::take(&mut ledger.current))?;
                if chunk >= 40 {
                    CHUNKS.delete(ctx, &(chunk - 40).to_string())?;
                }
            }
            LEDGER.set(ctx, ledger)?;
            return Ok(match closing {
                Some(outcome) => StepDecision::go_to(&Finish, outcome),
                None => StepDecision::go_to(&Track, None),
            });
        }
        let closes = CLOSE.condition_results(ctx)?;
        let outcome = if let Some(note) = closes.into_iter().next() {
            Outcome::SellerClosed { note }
        } else {
            Outcome::UnsoldInactivity
        };
        Ok(StepDecision::go_to(&Finish, outcome))
    }
}
// dex:group Auction
// dex:explanation Drain all accepted bids before ending the auction.
#[derive(Default)]
struct Finish;
impl Step for Finish {
    type Input = Outcome;
    fn execute(&self, ctx: &mut Context, outcome: Outcome) -> HandlerResult<StepDecision> {
        OUTCOME.set(ctx, outcome.clone())?;
        Ok(StepDecision::force_complete_if_channels_empty(
            outcome.clone(),
            StepMovement::to(
                &Track,
                match &outcome {
                    Outcome::SellerClosed { .. } => Some(outcome.clone()),
                    Outcome::UnsoldInactivity => None,
                },
            ),
            [BIDS.when_empty()],
        ))
    }
}

pub mod controller;
