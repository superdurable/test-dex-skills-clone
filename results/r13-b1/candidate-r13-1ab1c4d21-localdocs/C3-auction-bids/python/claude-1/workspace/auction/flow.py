"""Auction lot as one durable Dex Flow (Flow ID = lot ID).

Bids are accepted by a lock-free RPC that publishes to a Channel (concurrent
bidders never conflict). One Step drains the Channel in FIFO order, assigns
sequence numbers and appends to a chunked AttributeMap that keeps ~2,000 bids.
"""
import math
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone

from dex import (
    Attribute, AttributeMap, Channel, Context, Flow, PersistenceSchema, RPCResult,
    Step, StepDecision, StepMovement, StepList, StepOptions, Timer, Wait, go_to, graceful_complete,
    force_complete_if_channels_empty, rpc,
)

PAGE_SIZE = 50
RETAINED_BIDS = 2000
CHUNK = 50
MAX_BATCH = 500
IDLE_LIMIT = timedelta(days=30)

OPEN, ENDED = "open", "ended"
CLOSED_BY_SELLER, UNSOLD = "closed_by_seller", "unsold_no_bids_30_days"


@dataclass(frozen=True)
class BidRequest:
    bidder: str = ""
    amount: float = 0.0


@dataclass(frozen=True)
class BidMessage:
    bidder: str
    amount: float
    accepted_at: str


@dataclass(frozen=True)
class Bid:
    sequence: int  # 1-based, in acceptance order
    bidder: str
    amount: float
    accepted_at: str


@dataclass(frozen=True)
class BidChunk:
    bids: list[Bid] = field(default_factory=list)


@dataclass(frozen=True)
class BidReceipt:
    accepted: bool
    reason: str = ""


@dataclass(frozen=True)
class EndReceipt:
    ended: bool
    reason: str = ""


@dataclass(frozen=True)
class PageRequest:
    page: int = 0  # 0 = newest page


@dataclass(frozen=True)
class BidPage:
    page: int
    bids: list[Bid]  # newest first
    has_older: bool
    total_bids_accepted: int


@dataclass(frozen=True)
class DrainInput:
    reason: str = ""


STATUS = Attribute("lot-status", str)
END_KIND = Attribute("lot-end-kind", str)
END_NOTE = Attribute("lot-end-note", str)
TITLE = Attribute("lot-title", str)
BID_COUNT = Attribute("bid-count", int)
BID_CHUNKS = AttributeMap("bid-chunks", BidChunk)
BIDS = Channel("bids", BidMessage)
CLOSE = Channel("close-requests", str)


def _append(context: Context, messages: list[BidMessage]) -> None:
    count = BID_COUNT.get(context)
    chunks: dict[int, list[Bid]] = {}
    for m in messages:
        count += 1
        idx = (count - 1) // CHUNK
        if idx not in chunks:
            existing = BID_CHUNKS.get(context, str(idx))
            chunks[idx] = list(existing.bids) if existing else []
        chunks[idx].append(Bid(count, m.bidder, m.amount, m.accepted_at))
    for idx, bids in chunks.items():
        BID_CHUNKS.set(context, str(idx), BidChunk(bids))
    BID_COUNT.set(context, count)
    # Drop chunks older than the retained window.
    floor_chunk = max(0, count - RETAINED_BIDS) // CHUNK
    for key in BID_CHUNKS.get_all_instance_keys(context):
        if int(key) < floor_chunk:
            BID_CHUNKS.delete(context, key)


class Collect(Step[None]):
    """Wait for bids, a seller close, or 30 idle days; each pass restarts the timer."""

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_load_attribute_maps=(BID_CHUNKS,),
            execute_lock_attributes=(STATUS.lock(),),
        )

    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.any_of(
            BIDS.for_range(at_least=1, at_most=MAX_BATCH),
            CLOSE.for_one(),
            Timer.by_duration(IDLE_LIMIT),
        )

    def execute(self, context: Context, input: None) -> StepDecision:
        if context.has_timer_fired():
            if STATUS.get(context) != ENDED:
                STATUS.set(context, ENDED)
                END_KIND.set(context, UNSOLD)
            return go_to(Drain, DrainInput(UNSOLD))
        messages = list(BIDS.results(context))
        if messages:
            _append(context, messages)
            return go_to(Collect, None)
        # Seller close (the RPC already marked the lot ended); drain what was accepted.
        return go_to(Drain, DrainInput(CLOSED_BY_SELLER))


class Drain(Step[DrainInput]):
    """Lot is ended: record every bid accepted before the end, then close the Flow."""

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_load_attribute_maps=(BID_CHUNKS,))

    def wait_for(self, context: Context, input: DrainInput) -> Wait:
        return Wait.until(BIDS.at_most(MAX_BATCH))

    def execute(self, context: Context, input: DrainInput) -> StepDecision:
        messages = list(BIDS.results(context))
        if messages:
            _append(context, messages)
        return force_complete_if_channels_empty(
            input.reason, StepMovement.of(Drain, input), BIDS
        )


class AuctionLotFlow(Flow[None]):
    def __init__(self) -> None:
        self.collect = Collect()
        self.drain = Drain()

    def get_steps(self) -> StepList[None]:
        return StepList.start_step(self.collect).other_steps(self.drain)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            STATUS, TITLE, END_KIND, END_NOTE, BID_COUNT, BID_CHUNKS, BIDS, CLOSE
        )

    @rpc(timeout=timedelta(seconds=10))
    def place_bid(self, context: Context, bid: BidRequest) -> RPCResult[BidReceipt]:
        # No lock: concurrent bids only append to the Channel.
        bidder = (bid.bidder or "").strip() if isinstance(bid.bidder, str) else ""
        if not bidder:
            return RPCResult(BidReceipt(False, "bid has no bidder"))
        amount = bid.amount
        if (not isinstance(amount, (int, float)) or isinstance(amount, bool)
                or not math.isfinite(amount) or amount <= 0):
            return RPCResult(BidReceipt(False, "bid amount must be a positive number of US dollars"))
        if STATUS.get(context) != OPEN:
            return RPCResult(BidReceipt(False, "auction has ended"))
        BIDS.publish(context, BidMessage(
            bidder, float(amount), datetime.now(timezone.utc).isoformat()))
        return RPCResult(BidReceipt(True))

    @rpc(timeout=timedelta(seconds=10), lock_attributes=(STATUS.lock(),))
    def end_auction(self, context: Context, note: str) -> RPCResult[EndReceipt]:
        if STATUS.get(context) != OPEN:
            return RPCResult(EndReceipt(False, "auction has already ended"))
        STATUS.set(context, ENDED)
        END_KIND.set(context, CLOSED_BY_SELLER)
        END_NOTE.set(context, note or "")
        CLOSE.publish(context, note or "")
        return RPCResult(EndReceipt(True))

    @rpc(timeout=timedelta(seconds=10), load_attribute_maps=(BID_CHUNKS,))
    def get_bids_page(self, context: Context, request: PageRequest) -> RPCResult[BidPage]:
        total = BID_COUNT.get(context)
        oldest = max(1, total - RETAINED_BIDS + 1)  # oldest retained sequence
        page = max(0, request.page)
        hi = total - page * PAGE_SIZE
        lo = max(oldest, hi - PAGE_SIZE + 1)
        bids: list[Bid] = []
        for seq in range(hi, lo - 1, -1):
            chunk = BID_CHUNKS.get(context, str((seq - 1) // CHUNK))
            if chunk:
                bids.extend(b for b in chunk.bids if b.sequence == seq)
        return RPCResult(BidPage(page, bids, lo > oldest, total))
