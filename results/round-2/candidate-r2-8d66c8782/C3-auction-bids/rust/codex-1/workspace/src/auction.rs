use dex_sdk::{
    Attribute, AttributeMap, Channel, Context, Flow, HandlerResult, PersistenceSchema, Rpc,
    RpcList, RpcResult, Step, StepDecision, StepList, StepMovement, StepOptions, Timer, Wait,
};
use serde::{Deserialize, Serialize};
use std::{sync::LazyLock, time::Duration};

const PAGE: u64 = 50;
const RETAINED_PAGES: u64 = 40;
const INACTIVITY: Duration = Duration::from_secs(30 * 24 * 60 * 60);
pub static STATE: LazyLock<Attribute<AuctionState>> =
    LazyLock::new(|| Attribute::new("auction-state"));
pub static CHUNKS: LazyLock<AttributeMap<Vec<Bid>>> =
    LazyLock::new(|| AttributeMap::new("bid-chunks"));
static BIDS: LazyLock<Channel<BidInput>> = LazyLock::new(|| Channel::new("bids"));
static CLOSES: LazyLock<Channel<String>> = LazyLock::new(|| Channel::new("closes"));
pub const PLACE_BID: Rpc<BidInput, BidReceipt> = Rpc::new("PlaceBid");
pub const END_AUCTION: Rpc<String, ()> = Rpc::new("EndAuction");

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct BidInput {
    pub bidder: String,
    pub amount_cents: i64,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub enum BidReceipt {
    Accepted,
    Rejected(String),
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Bid {
    pub sequence: u64,
    pub bidder: String,
    pub amount_cents: i64,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub enum Ending {
    Seller { note: String },
    InactiveUnsold,
}
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct AuctionState {
    pub next_sequence: u64,
    pub ending: Option<Ending>,
}
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct LoopInput {
    pub ending: Option<Ending>,
}

#[derive(Default)]
pub struct AuctionFlow {
    init: Initialize,
    auction: AwaitAuction,
    finalize: Finalize,
}
impl Flow for AuctionFlow {
    type StartInput = ();
    fn steps(&self) -> StepList<'_, ()> {
        StepList::start(&self.init)
            .and(&self.auction)
            .and(&self.finalize)
    }
    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&STATE)
            .attribute_map(&CHUNKS)
            .channel(&BIDS)
            .channel(&CLOSES)
    }
    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .function(PLACE_BID, Self::place_bid)
            .procedure(END_AUCTION, Self::end_auction)
    }
}
impl AuctionFlow {
    fn place_bid(&self, ctx: &mut Context, bid: BidInput) -> HandlerResult<RpcResult<BidReceipt>> {
        let reason = if bid.bidder.trim().is_empty() {
            Some("bidder is required")
        } else if bid.amount_cents <= 0 {
            Some("amount must be positive")
        } else {
            None
        };
        if let Some(reason) = reason {
            return Ok(RpcResult::new(BidReceipt::Rejected(reason.into())));
        }
        BIDS.publish(ctx, bid)?;
        Ok(RpcResult::new(BidReceipt::Accepted))
    }
    fn end_auction(&self, ctx: &mut Context, note: String) -> HandlerResult<()> {
        CLOSES.publish(ctx, note)
    }
}

// dex:group group-id:setup group-label:"Open"
// dex:explanation text:"Initialize the auction state."
#[derive(Default)]
struct Initialize;
impl Step for Initialize {
    type Input = ();
    fn execute(&self, ctx: &mut Context, _: ()) -> HandlerResult<StepDecision> {
        STATE.set(
            ctx,
            AuctionState {
                next_sequence: 1,
                ending: None,
            },
        )?;
        Ok(StepDecision::go_to(&AwaitAuction, LoopInput::default()))
    }
}

// dex:group group-id:auction group-label:"Auction"
// dex:explanation text:"Record bids and close after a seller request or inactivity."
#[derive(Default)]
struct AwaitAuction;
impl Step for AwaitAuction {
    type Input = LoopInput;
    fn options(&self) -> StepOptions<LoopInput> {
        StepOptions::new().execute_load_attribute_map_instance(CHUNKS.load("current"))
    }
    fn wait_for(&self, _: &mut Context, input: LoopInput) -> HandlerResult<Wait> {
        if input.ending.is_some() {
            return Ok(Wait::until(BIDS.for_one()));
        }
        Ok(Wait::any_of([
            BIDS.for_one(),
            CLOSES.for_one(),
            Timer::by_duration(INACTIVITY).with_id("inactivity"),
        ]))
    }
    fn execute(&self, ctx: &mut Context, input: LoopInput) -> HandlerResult<StepDecision> {
        let mut state = STATE.get_required(ctx)?;
        let bids = BIDS.condition_results(ctx)?;
        if let Some(bid) = bids.into_iter().next() {
            let mut chunk = CHUNKS.get(ctx, "current")?.unwrap_or_default();
            chunk.push(Bid {
                sequence: state.next_sequence,
                bidder: bid.bidder,
                amount_cents: bid.amount_cents,
            });
            state.next_sequence += 1;
            if chunk.len() == PAGE as usize {
                let first = chunk[0].sequence;
                CHUNKS.set(ctx, &format!("{first:020}"), chunk)?;
                CHUNKS.delete(ctx, "current")?;
                if first > PAGE * RETAINED_PAGES {
                    CHUNKS.delete(ctx, &format!("{:020}", first - PAGE * RETAINED_PAGES))?;
                }
            } else {
                CHUNKS.set(ctx, "current", chunk)?;
            }
            state.ending = None;
            STATE.set(ctx, state)?;
            if let Some(ending @ Ending::Seller { .. }) = input.ending {
                return Ok(StepDecision::go_to(&Finalize, ending));
            }
            return Ok(StepDecision::go_to(&AwaitAuction, LoopInput::default()));
        }
        let ending = if ctx.has_any_timer_fired() {
            Ending::InactiveUnsold
        } else {
            Ending::Seller {
                note: CLOSES
                    .condition_results(ctx)?
                    .into_iter()
                    .next()
                    .unwrap_or_default(),
            }
        };
        Ok(StepDecision::go_to(&Finalize, ending))
    }
}

// dex:group group-id:auction group-label:"Auction"
// dex:explanation text:"Drain accepted bids before recording the ending."
#[derive(Default)]
struct Finalize;
impl Step for Finalize {
    type Input = Ending;
    fn execute(&self, ctx: &mut Context, ending: Ending) -> HandlerResult<StepDecision> {
        let mut state = STATE.get_required(ctx)?;
        state.ending = Some(ending.clone());
        STATE.set(ctx, state)?;
        Ok(StepDecision::force_complete_if_channels_empty(
            (),
            StepMovement::to(
                &AwaitAuction,
                LoopInput {
                    ending: Some(ending),
                },
            ),
            [BIDS.when_empty()],
        ))
    }
}
