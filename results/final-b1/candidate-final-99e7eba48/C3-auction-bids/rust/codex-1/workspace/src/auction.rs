use dex_sdk::{
    Attribute, AttributeMap, Channel, Context, Flow, HandlerError, HandlerResult,
    PersistenceSchema, Rpc, RpcList, RpcResult, Step, StepDecision, StepList, StepMovement,
    StepOptions, Timer, Wait,
};
use serde::{Deserialize, Serialize};
use std::{sync::LazyLock, time::Duration};

const PAGE: u64 = 50;
const RETAIN: u64 = 2000;
const CURRENT: &str = "current";
pub static STATE: LazyLock<Attribute<State>> = LazyLock::new(|| Attribute::new("auction-state"));
pub static CHUNKS: LazyLock<AttributeMap<Vec<Bid>>> =
    LazyLock::new(|| AttributeMap::new("bid-chunks"));
static EVENTS: LazyLock<Channel<Event>> = LazyLock::new(|| Channel::new("auction-events"));
pub const BID: Rpc<BidInput, ()> = Rpc::new("PlaceBid");
pub const CLOSE: Rpc<String, ()> = Rpc::new("CloseAuction");
pub const STATUS: Rpc<(), State> = Rpc::new("GetAuctionStatus");

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct State {
    pub next_sequence: u64,
    pub ending: Option<Ending>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub enum Ending {
    Seller { note: String },
    Inactivity,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct BidInput {
    pub bidder: String,
    pub amount_cents: i64,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Bid {
    pub sequence: u64,
    pub bidder: String,
    pub amount_cents: i64,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
enum Event {
    Bid(BidInput),
    Close(String),
}
#[derive(Default)]
pub struct AuctionFlow {
    watch: WatchAuction,
}
impl AuctionFlow {
    fn place_bid(&self, ctx: &mut Context, bid: BidInput) -> HandlerResult<()> {
        if bid.bidder.trim().is_empty() {
            return Err(HandlerError::new("InvalidBid", "bidder is required"));
        }
        if bid.amount_cents <= 0 {
            return Err(HandlerError::new("InvalidBid", "amount must be positive"));
        }
        EVENTS.publish(ctx, Event::Bid(bid))
    }
    fn close_auction(&self, ctx: &mut Context, note: String) -> HandlerResult<()> {
        EVENTS.publish(ctx, Event::Close(note))
    }
    fn get_status(&self, ctx: &mut Context) -> HandlerResult<RpcResult<State>> {
        Ok(RpcResult::new(STATE.get(ctx)?.unwrap_or_default()))
    }
}
impl Flow for AuctionFlow {
    type StartInput = ();
    fn steps(&self) -> StepList<'_, ()> {
        StepList::start(&self.watch)
    }
    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&STATE)
            .attribute_map(&CHUNKS)
            .channel(&EVENTS)
    }
    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .procedure(BID, Self::place_bid)
            .procedure(CLOSE, Self::close_auction)
            .function_without_input(STATUS, Self::get_status)
    }
}

// dex:group group-id:auction group-label:"Auction"
// dex:explanation text:"Record accepted bids and end after a seller request or 30 days without bids."
#[derive(Default)]
struct WatchAuction;
impl Step for WatchAuction {
    type Input = ();
    fn options(&self) -> StepOptions<()> {
        StepOptions::new().execute_load_attribute_map_instance(CHUNKS.load(CURRENT))
    }
    fn wait_for(&self, _: &mut Context, _: ()) -> HandlerResult<Wait> {
        Ok(Wait::any_of([
            EVENTS.for_one(),
            Timer::by_duration(Duration::from_secs(30 * 24 * 60 * 60)),
        ]))
    }
    fn execute(&self, ctx: &mut Context, _: ()) -> HandlerResult<StepDecision> {
        let mut state = STATE.get(ctx)?.unwrap_or(State {
            next_sequence: 1,
            ending: None,
        });
        let mut current = CHUNKS.get(ctx, CURRENT)?.unwrap_or_default();
        for event in EVENTS.condition_results(ctx)? {
            match event {
                Event::Bid(b) => {
                    if matches!(state.ending, Some(Ending::Inactivity)) {
                        state.ending = None;
                    }
                    if current.len() == PAGE as usize {
                        let first = current[0].sequence;
                        CHUNKS.set(ctx, &token(first), current)?;
                        current = Vec::new();
                    }
                    current.push(Bid {
                        sequence: state.next_sequence,
                        bidder: b.bidder,
                        amount_cents: b.amount_cents,
                    });
                    state.next_sequence += 1;
                    // Once a complete page falls outside the retention window it can be removed.
                    let oldest = state.next_sequence.saturating_sub(RETAIN);
                    if oldest > 1 && (oldest - 1) % PAGE == 0 {
                        CHUNKS.delete(ctx, &token(oldest - PAGE))?;
                    }
                    CHUNKS.set(ctx, CURRENT, current.clone())?;
                }
                Event::Close(note) => {
                    if state.ending.is_none() {
                        state.ending = Some(Ending::Seller { note });
                    }
                }
            }
        }
        if ctx.has_any_timer_fired() && state.ending.is_none() {
            state.ending = Some(Ending::Inactivity);
        }
        STATE.set(ctx, state.clone())?;
        if state.ending.is_some() {
            return Ok(StepDecision::force_complete_if_channels_empty(
                state,
                StepMovement::to(&WatchAuction, ()),
                [EVENTS.when_empty()],
            ));
        }
        Ok(StepDecision::go_to(&WatchAuction, ()))
    }
}
pub fn token(first: u64) -> String {
    format!("{first:020}")
}
