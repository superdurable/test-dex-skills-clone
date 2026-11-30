"""Single-lot auction as one durable Dex Flow.

Design (see README.md):
* ``place_bid`` / ``end_auction`` RPCs only validate and publish to Channels. They take no
  lock and write no Attribute, so concurrent bidders never conflict.
* The waiting Step is the only writer of lot state and bid history.
* Bids live in 50-bid chunks (one page = one chunk size); the newest 2,000+ are retained.
"""
from dataclasses import dataclass, field, replace
from datetime import datetime, timedelta, timezone

from dex import (
    Attribute, AttributeMap, Channel, Context, Flow, PersistenceSchema, RPCResult,
    Step, StepDecision, StepList, StepMovement, StepOptions, Timer, Wait, go_to,
    force_complete_if_channels_empty, rpc,
)

PAGE_SIZE = 50
CHUNK_SIZE = PAGE_SIZE
RETAINED_BIDS = 2000  # archived chunks kept: RETAINED_BIDS // CHUNK_SIZE
IDLE_LIMIT = timedelta(days=30)
MAX_BIDS_PER_COMMIT = 100
CURRENT = "current"
IDLE_TIMER_ID = "idle-30-days"

OPEN = "open"
ENDED = "ended"
ENDED_BY_SELLER = "ended_by_seller"
UNSOLD_NO_BIDS = "unsold_no_bids_for_30_days"


@dataclass(frozen=True)
class LotSpec:
    lot_id: str
    title: str = ""


@dataclass(frozen=True)
class BidRequest:
    bidder: str | None = None
    amount_usd_cents: int | None = None


@dataclass(frozen=True)
class AcceptedBid:  # queued in acceptance order
    bidder: str
    amount_usd_cents: int
    accepted_at: str


@dataclass(frozen=True)
class Bid:
    sequence: int
    bidder: str
    amount_usd_cents: int
    accepted_at: str


@dataclass(frozen=True)
class BidChunk:
    bids: list[Bid] = field(default_factory=list)


@dataclass(frozen=True)
class BidReceipt:
    accepted: bool
    reason: str = ""


@dataclass(frozen=True)
class EndRequest:
    closing_note: str = ""


@dataclass(frozen=True)
class EndReceipt:
    accepted: bool
    reason: str = ""


@dataclass(frozen=True)
class EndInfo:
    reason: str
    closing_note: str = ""


@dataclass(frozen=True)
class LotState:
    status: str = OPEN
    end_reason: str = ""
    closing_note: str = ""
    next_sequence: int = 0  # total bids ever recorded
    oldest_sequence: int = 0  # oldest retained bid


@dataclass(frozen=True)
class LotResult:
    end_reason: str
    total_bids: int


LOT_STATE = Attribute("lot-state", LotState)
BID_CHUNKS = AttributeMap("bid-chunks", BidChunk)
BIDS = Channel("accepted-bids", AcceptedBid)
END_REQUESTS = Channel("end-requests", EndRequest)


def chunk_key(first_sequence: int) -> str:
    return f"{first_sequence:012d}"


def validate_bid(request: BidRequest) -> str:
    """Return a refusal reason, or '' when the bid is valid."""
    if not isinstance(request.bidder, str) or not request.bidder.strip():
        return "A bid needs a bidder."
    amount = request.amount_usd_cents
    if isinstance(amount, bool) or not isinstance(amount, int) or amount <= 0:
        return "A bid amount must be a positive number of US dollars."
    return ""


def record_bids(context: Context, bids: list[AcceptedBid]) -> LotState:
    """Append bids to history, archive full chunks, drop chunks older than the retention."""
    state = LOT_STATE.get(context) or LotState()
    current = list((BID_CHUNKS.get(context, CURRENT) or BidChunk()).bids)
    next_sequence, oldest = state.next_sequence, state.oldest_sequence
    for bid in bids:
        current.append(Bid(next_sequence, bid.bidder, bid.amount_usd_cents, bid.accepted_at))
        next_sequence += 1
        if len(current) == CHUNK_SIZE:
            first = next_sequence - CHUNK_SIZE
            BID_CHUNKS.set(context, chunk_key(first), BidChunk(current))
            current = []
            expired = first - RETAINED_BIDS
            if expired >= 0:
                BID_CHUNKS.delete(context, chunk_key(expired))
                oldest = expired + CHUNK_SIZE
    BID_CHUNKS.set(context, CURRENT, BidChunk(current))
    state = replace(state, next_sequence=next_sequence, oldest_sequence=oldest)
    LOT_STATE.set(context, state)
    return state


_LOAD_CURRENT = StepOptions(execute_load_attribute_map_instances=(BID_CHUNKS.load(CURRENT),))


# dex:group group-id:bidding group-label:"Bidding"
# dex:explanation text:"Record accepted bids in order; each execution restarts the 30-day idle timer."
class AwaitBids(Step[LotSpec]):
    def get_step_options(self) -> StepOptions:
        return _LOAD_CURRENT

    def wait_for(self, context: Context, input: LotSpec) -> Wait:
        # Declaration order matters: bids win over the end request when both are ready.
        return Wait.any_of(
            BIDS.for_range(at_least=1, at_most=MAX_BIDS_PER_COMMIT),
            END_REQUESTS.for_one(),
            Timer.by_duration(IDLE_LIMIT, condition_id=IDLE_TIMER_ID),
        )

    def execute(self, context: Context, input: LotSpec) -> StepDecision:
        bids = list(BIDS.results(context))
        if bids:
            record_bids(context, bids)
            return go_to(self, input)  # new execution = fresh 30-day timer
        requests = END_REQUESTS.results(context)
        if requests:
            return go_to(EndLot, EndInfo(ENDED_BY_SELLER, requests[0].closing_note))
        return go_to(EndLot, EndInfo(UNSOLD_NO_BIDS))


# dex:group group-id:closing group-label:"Closing"
# dex:explanation text:"Record any bids accepted before the end, mark the lot ended, and close the Flow."
class EndLot(Step[EndInfo]):
    def get_step_options(self) -> StepOptions:
        return _LOAD_CURRENT

    def wait_for(self, context: Context, input: EndInfo) -> Wait:
        return Wait.until(BIDS.at_most(MAX_BIDS_PER_COMMIT))

    def execute(self, context: Context, input: EndInfo) -> StepDecision:
        bids = list(BIDS.results(context))
        state = record_bids(context, bids) if bids else (LOT_STATE.get(context) or LotState())
        LOT_STATE.set(context, replace(
            state, status=ENDED, end_reason=input.reason, closing_note=input.closing_note))
        result = LotResult(input.reason, state.next_sequence)
        # Close only when no accepted bid is still queued; otherwise record it first.
        return force_complete_if_channels_empty(result, StepMovement.of(EndLot, input), BIDS)


class AuctionLotFlow(Flow[LotSpec]):
    def __init__(self) -> None:
        self.await_bids = AwaitBids()
        self.end_lot = EndLot()

    def get_steps(self) -> StepList[LotSpec]:
        return StepList.start_step(self.await_bids).other_steps(self.end_lot)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(LOT_STATE, BID_CHUNKS, BIDS, END_REQUESTS)

    @rpc(timeout=timedelta(seconds=10))
    def place_bid(self, context: Context, request: BidRequest) -> RPCResult[BidReceipt]:
        reason = validate_bid(request)
        if reason:
            return RPCResult(BidReceipt(False, reason))
        state = LOT_STATE.get(context)
        if (state is not None and state.status != OPEN) or END_REQUESTS.size(context) > 0:
            return RPCResult(BidReceipt(False, "The auction has ended."))
        BIDS.publish(context, AcceptedBid(
            request.bidder.strip(), request.amount_usd_cents,  # type: ignore[union-attr,arg-type]
            datetime.now(timezone.utc).isoformat()))
        return RPCResult(BidReceipt(True))

    @rpc(timeout=timedelta(seconds=10))
    def end_auction(self, context: Context, request: EndRequest) -> RPCResult[EndReceipt]:
        state = LOT_STATE.get(context)
        if (state is not None and state.status != OPEN) or END_REQUESTS.size(context) > 0:
            return RPCResult(EndReceipt(False, "The auction has already ended."))
        END_REQUESTS.publish(context, request)
        return RPCResult(EndReceipt(True))
