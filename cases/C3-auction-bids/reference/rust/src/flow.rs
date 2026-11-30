//! AuctionLotFlow: one waiting Step records bids, restarts the quiet-period Timer, and ends the lot.

use std::sync::LazyLock;
use std::time::Duration;

use dex_sdk::{
    Attribute, AttributeMap, Channel, Context, Flow, HandlerError, HandlerResult,
    PersistenceSchema, Rpc, RpcList, Step, StepDecision, StepList, StepMovement, StepOptions,
    Timer, Wait,
};
use serde::{Deserialize, Serialize};

pub const BID_CHUNK_SIZE: usize = 50;
pub const KEPT_ARCHIVED_CHUNKS: u64 = 40;
pub const QUIET_PERIOD: Duration = Duration::from_secs(30 * 24 * 60 * 60);
pub const CURRENT_CHUNK: &str = "current";
pub const STATUS_ENDED_BY_SELLER: &str = "ended-by-seller";
pub const STATUS_UNSOLD: &str = "unsold";
const FLOW_ERROR_TYPE: &str = "AuctionLotFlow";

pub const PLACE_BID: Rpc<PlaceBidInput, ()> = Rpc::new("PlaceBid");
pub const END_AUCTION: Rpc<EndAuctionInput, ()> = Rpc::new("EndAuction");

// Declared before END_REQUESTS so bids pending with an end request are recorded first.
pub static BIDS: LazyLock<Channel<PlaceBidInput>> = LazyLock::new(|| Channel::new("bids"));
pub static END_REQUESTS: LazyLock<Channel<EndAuctionInput>> =
    LazyLock::new(|| Channel::new("end-requests"));
pub static LOT_STATE: LazyLock<Attribute<LotState>> = LazyLock::new(|| Attribute::new("lot-state"));
pub static BID_CHUNKS: LazyLock<AttributeMap<BidChunk>> =
    LazyLock::new(|| AttributeMap::new("bid-chunks"));

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaceBidInput {
    pub bidder: String,
    pub amount_usd: f64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EndAuctionInput {
    pub note: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Bid {
    pub sequence: u64,
    pub bidder: String,
    pub amount_usd: f64,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BidChunk {
    pub bids: Vec<Bid>,
}

/// Bookkeeping for the chunked history; archived chunks are keyed by chunk index.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LotState {
    pub next_sequence: u64,
    pub current_chunk_index: u64,
    pub oldest_kept_chunk: u64,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AwaitBidsInput {
    /// Set when the seller ended the lot while bids were still queued.
    pub end_note: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LotView {
    pub status: String,
    pub closing_note: Option<String>,
}

#[derive(Default)]
pub struct AuctionLotFlow {
    open_lot: OpenLot,
    await_bids: AwaitBids,
    end_by_seller: EndBySeller,
    end_unsold: EndUnsold,
}

impl AuctionLotFlow {
    fn place_bid(&self, context: &mut Context, input: PlaceBidInput) -> HandlerResult<()> {
        if input.bidder.trim().is_empty() {
            return Err(HandlerError::new(FLOW_ERROR_TYPE, "a bid needs a bidder"));
        }
        if !input.amount_usd.is_finite() || input.amount_usd <= 0.0 {
            return Err(HandlerError::new(FLOW_ERROR_TYPE, "a bid amount must be positive"));
        }
        BIDS.publish(context, input)
    }

    fn end_auction(&self, context: &mut Context, input: EndAuctionInput) -> HandlerResult<()> {
        END_REQUESTS.publish(context, input)
    }
}

impl Flow for AuctionLotFlow {
    type StartInput = ();

    fn flow_type(&self) -> &'static str {
        "AuctionLotFlow"
    }

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.open_lot)
            .and(&self.await_bids)
            .and(&self.end_by_seller)
            .and(&self.end_unsold)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&LOT_STATE)
            .attribute_map(&BID_CHUNKS)
            .channel(&BIDS)
            .channel(&END_REQUESTS)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .procedure(PLACE_BID, Self::place_bid)
            .procedure(END_AUCTION, Self::end_auction)
    }
}

// dex:group group-id:bidding group-label:"Bidding"
// dex:explanation text:"Open the lot with an empty bid history."
#[derive(Default)]
struct OpenLot;

impl Step for OpenLot {
    type Input = ();

    fn execute(&self, context: &mut Context, _input: ()) -> HandlerResult<StepDecision> {
        LOT_STATE.set(
            context,
            LotState {
                next_sequence: 1,
                current_chunk_index: 0,
                oldest_kept_chunk: 0,
            },
        )?;
        Ok(StepDecision::go_to(&AwaitBids, AwaitBidsInput::default()))
    }
}

// dex:group group-id:bidding group-label:"Bidding"
// dex:explanation text:"Record queued bids, or end the lot by the seller or after 30 quiet days."
#[derive(Default)]
struct AwaitBids;

impl Step for AwaitBids {
    type Input = AwaitBidsInput;

    fn options(&self) -> StepOptions<Self::Input> {
        // The only writer of the history, so no locks; load the one mutable chunk.
        StepOptions::new().execute_load_attribute_map_instance(BID_CHUNKS.load(CURRENT_CHUNK))
    }

    fn wait_for(&self, _context: &mut Context, input: AwaitBidsInput) -> HandlerResult<Wait> {
        if input.end_note.is_some() {
            // The seller already ended the lot; only drain the queued bids.
            return Ok(Wait::until(BIDS.at_least(1)));
        }
        Ok(Wait::any_of([
            BIDS.at_least(1),
            END_REQUESTS.for_one(),
            Timer::by_duration(QUIET_PERIOD),
        ]))
    }

    fn execute(&self, context: &mut Context, input: AwaitBidsInput) -> HandlerResult<StepDecision> {
        if context.has_any_timer_fired() {
            return Ok(StepDecision::go_to(&EndUnsold, ()));
        }
        let bids = BIDS.condition_results(context)?;
        if !bids.is_empty() {
            record_bids(context, bids)?;
            if let Some(note) = input.end_note {
                return Ok(StepDecision::go_to(&EndBySeller, EndAuctionInput { note }));
            }
            // A new execution registers a new wait, so the 30 days restart.
            return Ok(StepDecision::go_to(&AwaitBids, AwaitBidsInput::default()));
        }
        let end = END_REQUESTS
            .condition_results(context)?
            .into_iter()
            .next()
            .ok_or_else(|| HandlerError::new(FLOW_ERROR_TYPE, "no bid, end request, or Timer won"))?;
        Ok(StepDecision::go_to(&EndBySeller, end))
    }
}

/// Appends bids to "current", archives a full chunk by index, and deletes the chunk past the window.
fn record_bids(context: &mut Context, bids: Vec<PlaceBidInput>) -> HandlerResult<()> {
    let mut state = LOT_STATE.get_required(context)?;
    let mut current = BID_CHUNKS.get(context, CURRENT_CHUNK)?.unwrap_or_default();
    for bid in bids {
        if current.bids.len() == BID_CHUNK_SIZE {
            let archived_index = state.current_chunk_index;
            BID_CHUNKS.set(context, &chunk_token(archived_index), std::mem::take(&mut current))?;
            if archived_index >= KEPT_ARCHIVED_CHUNKS {
                BID_CHUNKS.delete(context, &chunk_token(archived_index - KEPT_ARCHIVED_CHUNKS))?;
                state.oldest_kept_chunk = archived_index - KEPT_ARCHIVED_CHUNKS + 1;
            }
            state.current_chunk_index += 1;
        }
        current.bids.push(Bid {
            sequence: state.next_sequence,
            bidder: bid.bidder,
            amount_usd: bid.amount_usd,
        });
        state.next_sequence += 1;
    }
    BID_CHUNKS.set(context, CURRENT_CHUNK, current)?;
    LOT_STATE.set(context, state)
}

// dex:group group-id:end group-label:"End"
// dex:explanation text:"End the lot with the seller's note once no bid is still queued."
#[derive(Default)]
struct EndBySeller;

impl Step for EndBySeller {
    type Input = EndAuctionInput;

    fn execute(&self, _context: &mut Context, input: EndAuctionInput) -> HandlerResult<StepDecision> {
        Ok(StepDecision::force_complete_if_channels_empty(
            LotView {
                status: STATUS_ENDED_BY_SELLER.to_owned(),
                closing_note: Some(input.note.clone()),
            },
            StepMovement::to(
                &AwaitBids,
                AwaitBidsInput {
                    end_note: Some(input.note),
                },
            ),
            [BIDS.when_empty()],
        ))
    }
}

// dex:group group-id:end group-label:"End"
// dex:explanation text:"End the lot as unsold after 30 days without a bid."
#[derive(Default)]
struct EndUnsold;

impl Step for EndUnsold {
    type Input = ();

    fn execute(&self, _context: &mut Context, _input: ()) -> HandlerResult<StepDecision> {
        Ok(StepDecision::force_complete_if_channels_empty(
            LotView {
                status: STATUS_UNSOLD.to_owned(),
                closing_note: None,
            },
            StepMovement::to(&AwaitBids, AwaitBidsInput::default()),
            [BIDS.when_empty(), END_REQUESTS.when_empty()],
        ))
    }
}

/// Returns the archived chunk key for a chunk index, zero-padded to 20 digits.
pub fn chunk_token(chunk_index: u64) -> String {
    format!("{chunk_index:020}")
}
