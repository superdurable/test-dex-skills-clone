use std::collections::BTreeMap;
use std::sync::LazyLock;
use std::time::{Duration, SystemTime};

use dex_sdk::{
    Attribute, AttributeMap, Channel, Context, Flow, HandlerError, HandlerResult,
    PersistenceSchema, Rpc, RpcList, RpcResult, Step, StepDecision, StepList, StepMovement,
    StepOptions, Timer, Wait,
};
use serde::{Deserialize, Serialize};

pub(crate) const PAGE_SIZE: u64 = 50;
pub(crate) const RETAINED_BIDS: u64 = 2_000;
const IDLE_PERIOD: Duration = Duration::from_secs(30 * 24 * 60 * 60);

pub(crate) static TOTAL: LazyLock<Attribute<u64>> =
    LazyLock::new(|| Attribute::new("accepted-count"));
pub(crate) static BIDS: LazyLock<AttributeMap<Vec<Bid>>> =
    LazyLock::new(|| AttributeMap::new("recent-bids"));
pub(crate) static SELLER_NOTE: LazyLock<Attribute<String>> =
    LazyLock::new(|| Attribute::new("seller-note"));
static LAST_BID: LazyLock<Attribute<SystemTime>> = LazyLock::new(|| Attribute::new("last-bid-at"));
static COMMANDS: LazyLock<Channel<Command>> = LazyLock::new(|| Channel::new("auction-commands"));

pub const PLACE_BID: Rpc<PlaceBid, Admission> = Rpc::new("PlaceBid");
pub const CLOSE_LOT: Rpc<String, Admission> = Rpc::new("CloseLot");

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct PlaceBid {
    pub bidder: Option<String>,
    pub usd: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(tag = "result", rename_all = "snake_case")]
pub enum Admission {
    Accepted,
    CloseRequested,
    Refused { reason: String },
}

impl Admission {
    pub(crate) fn refused(reason: impl Into<String>) -> Self {
        Self::Refused {
            reason: reason.into(),
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Bid {
    pub sequence: u64,
    pub bidder: String,
    pub usd_cents: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(tag = "reason", rename_all = "snake_case")]
pub enum Ending {
    SellerClosed { note: String },
    InactivityUnsold,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum Command {
    Bid {
        bidder: String,
        cents: u64,
        submitted_at: SystemTime,
    },
    Close {
        note: String,
    },
}

#[derive(Default)]
pub struct LotAuction {
    record: RecordBids,
}

impl Flow for LotAuction {
    type StartInput = ();

    fn steps(&self) -> StepList<'_, ()> {
        StepList::start(&self.record)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&TOTAL)
            .attribute_map(&BIDS)
            .attribute(&SELLER_NOTE)
            .attribute(&LAST_BID)
            .channel(&COMMANDS)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .function(PLACE_BID, Self::place_bid)
            .function(CLOSE_LOT, Self::close_lot)
    }
}

impl LotAuction {
    fn place_bid(&self, ctx: &mut Context, input: PlaceBid) -> HandlerResult<RpcResult<Admission>> {
        let bidder = input.bidder.as_deref().unwrap_or_default().trim();
        if bidder.is_empty() {
            return Ok(RpcResult::new(Admission::refused("bidder is required")));
        }
        if bidder.len() > 256 {
            return Ok(RpcResult::new(Admission::refused(
                "bidder ID exceeds 256 bytes",
            )));
        }
        let Some(cents) = parse_usd(&input.usd) else {
            return Ok(RpcResult::new(Admission::refused(
                "amount must be positive USD representable in whole cents",
            )));
        };
        if SELLER_NOTE.get(ctx)?.is_some() {
            return Ok(RpcResult::new(Admission::refused("seller requested close")));
        }

        COMMANDS.publish(
            ctx,
            Command::Bid {
                bidder: bidder.to_owned(),
                cents,
                submitted_at: SystemTime::now(),
            },
        )?;
        Ok(RpcResult::new(Admission::Accepted))
    }

    fn close_lot(&self, ctx: &mut Context, note: String) -> HandlerResult<RpcResult<Admission>> {
        if note.len() > 4096 {
            return Ok(RpcResult::new(Admission::refused(
                "closing note exceeds 4096 bytes",
            )));
        }
        if SELLER_NOTE.get(ctx)?.is_none() {
            COMMANDS.publish(ctx, Command::Close { note })?;
        }
        Ok(RpcResult::new(Admission::CloseRequested))
    }
}

fn parse_usd(usd: &str) -> Option<u64> {
    let usd = usd.trim();
    let (whole, fraction) = usd.split_once('.').unwrap_or((usd, ""));
    if (whole.is_empty() && fraction.is_empty())
        || !whole
            .bytes()
            .chain(fraction.bytes())
            .all(|b| b.is_ascii_digit())
        || fraction.len() > 2
    {
        return None;
    }
    let dollars: u64 = if whole.is_empty() {
        0
    } else {
        whole.parse().ok()?
    };
    let cents: u64 = match fraction.len() {
        0 => 0,
        1 => fraction.parse::<u64>().ok()? * 10,
        _ => fraction.parse().ok()?,
    };
    dollars
        .checked_mul(100)?
        .checked_add(cents)
        .filter(|&value| value > 0)
}

#[derive(Default)]
// dex:group group-id:auction group-label:"Auction"
// dex:explanation text:"Record bids in queue order and end the auction after seller close or inactivity."
struct RecordBids;

impl Step for RecordBids {
    type Input = ();

    fn options(&self) -> StepOptions<()> {
        next_bucket_loads(0)
    }

    fn wait_for(&self, ctx: &mut Context, _: ()) -> HandlerResult<Wait> {
        let commands = COMMANDS.range(Some(1), Some(PAGE_SIZE as usize));
        if SELLER_NOTE.get(ctx)?.is_some() {
            return Ok(Wait::until(commands));
        }

        let last_activity = LAST_BID.get(ctx)?.unwrap_or_else(|| ctx.flow_started_at());
        let remaining = (last_activity + IDLE_PERIOD)
            .duration_since(SystemTime::now())
            .unwrap_or_default();
        let seconds = remaining.as_secs() + u64::from(remaining.subsec_nanos() > 0);

        Ok(Wait::any_of([
            commands,
            Timer::by_duration(Duration::from_secs(seconds.max(1))).with_id("inactivity"),
        ]))
    }

    fn execute(&self, ctx: &mut Context, _: ()) -> HandlerResult<StepDecision> {
        let mut total = TOTAL.get(ctx)?.unwrap_or_default();
        let mut last_bid_at = LAST_BID.get(ctx)?;
        let mut note = SELLER_NOTE.get(ctx)?;
        let mut buckets = BTreeMap::new();

        for command in COMMANDS.condition_results(ctx)? {
            match command {
                Command::Bid {
                    bidder,
                    cents,
                    submitted_at,
                } => {
                    total = total.checked_add(1).ok_or_else(|| {
                        HandlerError::new("SequenceOverflow", "bid sequence exhausted")
                    })?;
                    let key = bucket_key(total);
                    let bucket = match buckets.entry(key) {
                        std::collections::btree_map::Entry::Occupied(entry) => entry.into_mut(),
                        std::collections::btree_map::Entry::Vacant(entry) => {
                            let stored = BIDS.get(ctx, entry.key())?.unwrap_or_default();
                            entry.insert(stored)
                        }
                    };
                    let bid = Bid {
                        sequence: total,
                        bidder,
                        usd_cents: cents,
                    };
                    let offset = bucket_offset(total);
                    if offset == bucket.len() {
                        bucket.push(bid);
                    } else {
                        bucket[offset] = bid;
                    }
                    last_bid_at =
                        Some(last_bid_at.map_or(submitted_at, |last| last.max(submitted_at)));
                }
                Command::Close { note: incoming } => {
                    if note.is_none() {
                        SELLER_NOTE.set(ctx, incoming.clone())?;
                        note = Some(incoming);
                    }
                }
            }
        }

        if !buckets.is_empty() {
            for (key, bids) in buckets {
                BIDS.set(ctx, &key, bids)?;
            }
            TOTAL.set(ctx, total)?;
            if let Some(at) = last_bid_at {
                LAST_BID.set(ctx, at)?;
            }
        }

        if let Some(note) = note {
            return Ok(StepDecision::force_complete_if_channels_empty(
                Ending::SellerClosed { note },
                StepMovement::to_with_options(&RecordBids, (), next_bucket_loads(total)),
                [COMMANDS.when_empty()],
            ));
        }
        if ctx.has_any_timer_fired() {
            return Ok(StepDecision::force_complete_if_channels_empty(
                Ending::InactivityUnsold,
                StepMovement::to_with_options(&RecordBids, (), next_bucket_loads(total)),
                [COMMANDS.when_empty()],
            ));
        }
        Ok(StepDecision::go_to_many([StepMovement::to_with_options(
            &RecordBids,
            (),
            next_bucket_loads(total),
        )]))
    }
}

pub(crate) fn bucket_key(sequence: u64) -> String {
    (((sequence - 1) % RETAINED_BIDS) / PAGE_SIZE).to_string()
}

pub(crate) fn bucket_offset(sequence: u64) -> usize {
    ((sequence - 1) % PAGE_SIZE) as usize
}

fn next_bucket_loads(total: u64) -> StepOptions<()> {
    let first = bucket_key(total.saturating_add(1));
    let last = bucket_key(total.saturating_add(PAGE_SIZE));
    let options = StepOptions::new().execute_load_attribute_map_instance(BIDS.load(&first));
    if first == last {
        options
    } else {
        options.execute_load_attribute_map_instance(BIDS.load(last))
    }
}
