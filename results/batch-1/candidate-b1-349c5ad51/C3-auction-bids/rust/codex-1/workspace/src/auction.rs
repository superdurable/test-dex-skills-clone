use dex_sdk::*;
use serde::{Deserialize, Serialize};
use std::{sync::LazyLock, time::Duration};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Bid {
    pub bidder: String,
    pub amount_cents: i64,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub enum Status {
    Open,
    Closing(String),
    EndedSeller(String),
    EndedInactivity,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub enum Command {
    Bid(Bid),
    Close(String),
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub enum Admission {
    Accepted,
    Refused(String),
}
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Index {
    pub count: u64,
}

pub static STATUS: LazyLock<Attribute<Status>> = LazyLock::new(|| Attribute::new("status"));
pub static INDEX: LazyLock<Attribute<Index>> = LazyLock::new(|| Attribute::new("index"));
pub static PAGES: LazyLock<AttributeMap<Vec<Bid>>> = LazyLock::new(|| AttributeMap::new("pages"));
pub static COMMANDS: LazyLock<Channel<Command>> = LazyLock::new(|| Channel::new("commands"));
pub const PLACE_BID: Rpc<Bid, Admission> = Rpc::new("PlaceBid");
pub const END_AUCTION: Rpc<String, Admission> = Rpc::new("EndAuction");

#[derive(Default)]
pub struct Auction {
    init: Initialize,
    wait: AwaitCommand,
}
impl Flow for Auction {
    type StartInput = ();
    fn steps(&self) -> StepList<'_, ()> {
        StepList::start(&self.init).and(&self.wait)
    }
    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&STATUS)
            .attribute(&INDEX)
            .attribute_map(&PAGES)
            .channel(&COMMANDS)
    }
    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .function(PLACE_BID.lock(STATUS.lock()), Self::place_bid)
            .function(END_AUCTION.lock(STATUS.lock()), Self::end_auction)
    }
}
impl Auction {
    fn place_bid(&self, ctx: &mut Context, bid: Bid) -> HandlerResult<RpcResult<Admission>> {
        if bid.bidder.trim().is_empty() {
            return Ok(RpcResult::new(Admission::Refused(
                "A bidder is required".into(),
            )));
        }
        if bid.amount_cents <= 0 {
            return Ok(RpcResult::new(Admission::Refused(
                "Amount must be positive".into(),
            )));
        }
        if !matches!(STATUS.get(ctx)?, None | Some(Status::Open)) {
            return Ok(RpcResult::new(Admission::Refused(
                "Auction has ended or is closing".into(),
            )));
        }
        COMMANDS.publish(ctx, Command::Bid(bid))?;
        Ok(RpcResult::new(Admission::Accepted))
    }
    fn end_auction(&self, ctx: &mut Context, note: String) -> HandlerResult<RpcResult<Admission>> {
        if !matches!(STATUS.get(ctx)?, None | Some(Status::Open)) {
            return Ok(RpcResult::new(Admission::Refused(
                "Auction has ended or is closing".into(),
            )));
        }
        STATUS.set(ctx, Status::Closing(note.clone()))?;
        COMMANDS.publish(ctx, Command::Close(note))?;
        Ok(RpcResult::new(Admission::Accepted))
    }
}

// dex:group group-id:auction group-label:"Auction"
// dex:explanation text:"Initialize the auction before accepting bids."
#[derive(Default)]
struct Initialize;
impl Step for Initialize {
    type Input = ();
    fn options(&self) -> StepOptions<()> {
        StepOptions::new().execute_lock(STATUS.lock())
    }
    fn execute(&self, ctx: &mut Context, _: ()) -> HandlerResult<StepDecision> {
        if STATUS.get(ctx)?.is_none() {
            STATUS.set(ctx, Status::Open)?;
        }
        INDEX.set(ctx, Index::default())?;
        Ok(StepDecision::go_to(&AwaitCommand, ()))
    }
}

// dex:group group-id:auction group-label:"Auction"
// dex:explanation text:"Record bids and end the auction."
#[derive(Default)]
struct AwaitCommand;
impl Step for AwaitCommand {
    type Input = ();
    fn options(&self) -> StepOptions<()> {
        StepOptions::new()
            .execute_lock(STATUS.lock())
            .execute_load_attribute_map_instance(PAGES.load("current"))
            .execute_load_channel(&COMMANDS)
    }
    fn wait_for(&self, _: &mut Context, _: ()) -> HandlerResult<Wait> {
        Ok(Wait::any_of([
            COMMANDS.for_one(),
            Timer::by_duration(Duration::from_secs(30 * 24 * 60 * 60)).with_id("inactivity"),
        ]))
    }
    fn execute(&self, ctx: &mut Context, _: ()) -> HandlerResult<StepDecision> {
        if ctx.has_any_timer_fired() {
            if COMMANDS.size(ctx)? > 0 || matches!(STATUS.get(ctx)?, Some(Status::Closing(_))) {
                return Ok(StepDecision::go_to(&AwaitCommand, ()));
            }
            STATUS.set(ctx, Status::EndedInactivity)?;
            return Ok(StepDecision::force_complete(()));
        }
        for command in COMMANDS.condition_results(ctx)? {
            match command {
                Command::Bid(bid) => {
                    let mut index = INDEX.get_required(ctx)?;
                    let mut page = PAGES.get(ctx, "current")?.unwrap_or_default();
                    page.push(bid);
                    index.count += 1;
                    if page.len() == 50 {
                        let number = (index.count / 50) - 1;
                        PAGES.set(ctx, &format!("{number:020}"), page)?;
                        PAGES.set(ctx, "current", Vec::new())?;
                        if number >= 40 {
                            PAGES.delete(ctx, &format!("{:020}", number - 40))?;
                        }
                    } else {
                        PAGES.set(ctx, "current", page)?;
                    }
                    INDEX.set(ctx, index)?;
                }
                Command::Close(note) => {
                    STATUS.set(ctx, Status::EndedSeller(note))?;
                    return Ok(StepDecision::force_complete(()));
                }
            }
        }
        Ok(StepDecision::go_to(&AwaitCommand, ()))
    }
}
