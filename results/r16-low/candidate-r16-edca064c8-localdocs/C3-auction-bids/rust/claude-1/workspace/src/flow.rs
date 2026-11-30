//! The lot Flow: one Flow per lot (Flow ID = lot ID).
//!
//! Bids and the seller's end command are published (lock-free) to one Channel by RPCs, so
//! concurrent bidders never conflict. One Step drains the Channel in commit order, assigns
//! sequence numbers, stores the newest bids in paged AttributeMap instances, and restarts the
//! idle Timer on every loop.
use std::collections::BTreeMap;
use std::sync::LazyLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use dex_sdk::*;
use serde::{Deserialize, Serialize};

pub const PAGE_SIZE: u64 = 50;
/// Pages kept besides the newest one: 41 pages hold at least the newest 2,000 bids.
const EXTRA_PAGES_KEPT: u64 = 40;
pub const DEFAULT_IDLE_TIMEOUT_SECS: u64 = 30 * 24 * 3600;

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct LotStart {
    /// Seconds without a bid before the lot ends unsold; None means 30 days.
    pub idle_timeout_secs: Option<u64>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct Bid {
    pub seq: u64,
    pub bidder: String,
    pub amount_cents: i64,
    pub placed_at_ms: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub enum EndReason {
    SellerClosed { note: String },
    UnsoldNoBids,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct LotState {
    pub open: bool,
    pub end_reason: Option<EndReason>,
    pub ended_at_ms: Option<u64>,
    /// Sequence number of the newest accepted bid (= total bids accepted so far).
    pub last_seq: u64,
    pub high_bid_cents: Option<i64>,
    pub idle_timeout_secs: u64,
    /// Index of the oldest retained page.
    pub oldest_page: u64,
}

impl LotState {
    pub fn new(idle_timeout_secs: u64) -> Self {
        Self {
            open: true,
            end_reason: None,
            ended_at_ms: None,
            last_seq: 0,
            high_bid_cents: None,
            idle_timeout_secs,
            oldest_page: 0,
        }
    }
    pub fn oldest_retained_seq(&self) -> u64 {
        self.oldest_page * PAGE_SIZE + 1
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub enum Command {
    Bid { bidder: String, amount_cents: i64, placed_at_ms: u64 },
    End { note: String },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct BidRequest {
    pub bidder: String,
    pub amount_cents: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub enum BidReceipt {
    Accepted,
    Rejected { reason: String },
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub enum EndReceipt {
    Ending,
    AlreadyEnded,
}

pub static LOT_STATE: LazyLock<Attribute<LotState>> = LazyLock::new(|| Attribute::new("lot-state"));
pub static BID_PAGES: LazyLock<AttributeMap<Vec<Bid>>> =
    LazyLock::new(|| AttributeMap::new("bid-pages"));
pub static COMMANDS: LazyLock<Channel<Command>> = LazyLock::new(|| Channel::new("lot-commands"));

pub const PLACE_BID: Rpc<BidRequest, BidReceipt> = Rpc::new("PlaceBid");
pub const END_AUCTION: Rpc<String, EndReceipt> = Rpc::new("EndAuction");

pub fn page_key(page: u64) -> String {
    format!("p{page}")
}

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// Returns why a bid is invalid, if it is.
pub fn validate_bid(bidder: &str, amount_cents: i64) -> Option<String> {
    if bidder.trim().is_empty() {
        return Some("a bid needs a bidder".to_string());
    }
    if amount_cents <= 0 {
        return Some("the bid amount must be greater than zero".to_string());
    }
    None
}

#[derive(Default)]
pub struct AuctionLotFlow {
    accept_bids: AcceptBids,
}

impl Flow for AuctionLotFlow {
    type StartInput = LotStart;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.accept_bids)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&LOT_STATE)
            .attribute_map(&BID_PAGES)
            .channel(&COMMANDS)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .function(PLACE_BID, Self::place_bid)
            .function(END_AUCTION, Self::end_auction)
    }
}

impl AuctionLotFlow {
    fn place_bid(&self, context: &mut Context, request: BidRequest) -> HandlerResult<RpcResult<BidReceipt>> {
        if let Some(reason) = validate_bid(&request.bidder, request.amount_cents) {
            return Ok(RpcResult::new(BidReceipt::Rejected { reason }));
        }
        if let Some(state) = LOT_STATE.get(context)? {
            if !state.open {
                return Ok(RpcResult::new(BidReceipt::Rejected {
                    reason: "the auction has ended".to_string(),
                }));
            }
        }
        COMMANDS.publish(
            context,
            Command::Bid {
                bidder: request.bidder,
                amount_cents: request.amount_cents,
                placed_at_ms: now_ms(),
            },
        )?;
        Ok(RpcResult::new(BidReceipt::Accepted))
    }

    fn end_auction(&self, context: &mut Context, note: String) -> HandlerResult<RpcResult<EndReceipt>> {
        if let Some(state) = LOT_STATE.get(context)? {
            if !state.open {
                return Ok(RpcResult::new(EndReceipt::AlreadyEnded));
            }
        }
        COMMANDS.publish(context, Command::End { note })?;
        Ok(RpcResult::new(EndReceipt::Ending))
    }
}

#[derive(Default)]
// dex:group group-id:bids group-label:"Bids"
// dex:explanation text:"Records accepted bids in order, and ends the lot on the seller's command or after the idle period."
struct AcceptBids;

impl Step for AcceptBids {
    type Input = LotStart;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new().execute_load_attribute_map(&BID_PAGES)
    }

    fn wait_for(&self, context: &mut Context, _input: Self::Input) -> HandlerResult<Wait> {
        let state = LOT_STATE.get_required(context)?;
        if state.open {
            // A fresh Timer on every loop: each bid restarts the idle period.
            Ok(Wait::any_of([
                COMMANDS.at_least(1),
                Timer::by_duration(Duration::from_secs(state.idle_timeout_secs)),
            ]))
        } else {
            // Closing: only drain bids that were accepted before the end took effect.
            Ok(Wait::until(COMMANDS.at_least(1)))
        }
    }

    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        let mut state = LOT_STATE.get_required(context)?;
        let again = || StepMovement::to(&AcceptBids, input.clone());

        if state.open && context.has_any_timer_fired() {
            if COMMANDS.size(context)? > 0 {
                // A bid is waiting: the idle period restarts instead of ending the lot.
                return Ok(StepDecision::go_to(&AcceptBids, input));
            }
            state.open = false;
            state.end_reason = Some(EndReason::UnsoldNoBids);
            state.ended_at_ms = Some(now_ms());
            LOT_STATE.set(context, state.clone())?;
            return Ok(StepDecision::force_complete_if_channels_empty(
                state, again(), [COMMANDS.when_empty()],
            ));
        }

        let commands = COMMANDS.condition_results(context)?;
        let mut pages: BTreeMap<u64, Vec<Bid>> = BTreeMap::new();
        for command in commands {
            match command {
                Command::Bid { bidder, amount_cents, placed_at_ms } => {
                    state.last_seq += 1;
                    let seq = state.last_seq;
                    let page = (seq - 1) / PAGE_SIZE;
                    if !pages.contains_key(&page) {
                        let stored = BID_PAGES.get(context, &page_key(page))?.unwrap_or_default();
                        pages.insert(page, stored);
                    }
                    pages.get_mut(&page).expect("page just inserted").push(Bid {
                        seq,
                        bidder,
                        amount_cents,
                        placed_at_ms,
                    });
                    if state.high_bid_cents.is_none_or(|high| amount_cents > high) {
                        state.high_bid_cents = Some(amount_cents);
                    }
                }
                Command::End { note } => {
                    if state.open {
                        state.open = false;
                        state.end_reason = Some(EndReason::SellerClosed { note });
                        state.ended_at_ms = Some(now_ms());
                    }
                }
            }
        }
        for (page, bids) in &pages {
            BID_PAGES.set(context, &page_key(*page), bids.clone())?;
        }
        // Drop pages older than the newest 41 (at least the newest 2,000 bids stay).
        if state.last_seq > 0 {
            let keep_from = ((state.last_seq - 1) / PAGE_SIZE).saturating_sub(EXTRA_PAGES_KEPT);
            for page in state.oldest_page..keep_from {
                BID_PAGES.delete(context, &page_key(page))?;
            }
            state.oldest_page = state.oldest_page.max(keep_from);
        }
        LOT_STATE.set(context, state.clone())?;

        if state.open {
            Ok(StepDecision::go_to(&AcceptBids, input))
        } else {
            // Finish only when no accepted bid is still queued.
            Ok(StepDecision::force_complete_if_channels_empty(
                state, again(), [COMMANDS.when_empty()],
            ))
        }
    }
}
