"""One-lot auction as a Dex Flow.

Design (see README.md):
* place_bid is a lock-free RPC: it validates, then publishes to the BIDS Channel.
  Publishing never conflicts, so concurrent valid bids are never refused.
* One Step (RecordBids) is the only writer of the bid history; it drains the
  Channel in order, so acceptance order == commit order of the publications.
* RecordBids also races a 30-day Timer against the Channel. Every loop starts a
  fresh Timer, so each bid restarts the 30 days.
* Bid history lives in 50-bid chunks of an AttributeMap; chunks older than the
  newest 2,000 bids are deleted.
* An ended lot stays a running Flow (status ENDED) so it stays readable past the
  closed-run retention period.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
from uuid import uuid4

from dex import (
    Attribute,
    AttributeMap,
    Channel,
    Context,
    Flow,
    PersistenceSchema,
    RPCResult,
    Step,
    StepDecision,
    StepList,
    StepOptions,
    Timer,
    Wait,
    go_to,
    rpc,
)

OPEN = "open"
ENDED = "ended"
ENDED_BY_SELLER = "ended_by_seller"
ENDED_UNSOLD = "unsold_no_bids_30_days"

IDLE_LIMIT = timedelta(days=30)
PAGE_SIZE = 50
KEEP_BIDS = 2000
MAX_BATCH = 500  # well under the 1000-message Channel limit


@dataclass(frozen=True)
class LotInput:
    lot_id: str
    title: str = ""


@dataclass(frozen=True)
class BidRequest:
    bidder: str
    amount: str  # decimal US dollars, e.g. "125.50"


@dataclass(frozen=True)
class BidSubmission:
    bid_id: str
    bidder: str
    amount: str
    placed_at: str


@dataclass(frozen=True)
class BidReceipt:
    accepted: bool
    reason: str = ""
    bid_id: str = ""


@dataclass(frozen=True)
class Bid:
    seq: int  # 1-based order of acceptance
    bid_id: str
    bidder: str
    amount: str
    placed_at: str


@dataclass
class BidChunk:
    bids: list[Bid] = field(default_factory=list)


@dataclass(frozen=True)
class EndRequest:
    note: str = ""


@dataclass(frozen=True)
class EndReceipt:
    ended: bool
    reason: str = ""


STATUS = Attribute("lot-status", str)
END_REASON = Attribute("lot-end-reason", str)
END_NOTE = Attribute("lot-closing-note", str)
ENDED_AT = Attribute("lot-ended-at", str)
TOTAL_BIDS = Attribute("lot-total-bids", int)
BID_CHUNKS = AttributeMap("bid-chunks", BidChunk)
BIDS = Channel("incoming-bids", BidSubmission)


def validate_bid(bidder: object, amount: object) -> tuple[str, str]:
    """Return (normalized amount, '') or ('', reason)."""
    if not isinstance(bidder, str) or not bidder.strip():
        return "", "A bid needs a bidder."
    if isinstance(amount, bool) or amount is None:
        return "", "The bid amount must be a positive number of US dollars."
    try:
        value = Decimal(str(amount).strip())
    except (InvalidOperation, ValueError):
        return "", "The bid amount must be a positive number of US dollars."
    if not value.is_finite() or value <= 0:
        return "", "The bid amount must be a positive number of US dollars."
    return format(value, "f"), ""


class RecordBids(Step[LotInput]):
    """Sole writer of bid history; also ends the lot after 30 idle days."""

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_lock_attributes=(STATUS.lock(),),
            execute_load_attribute_maps=(BID_CHUNKS,),
        )

    def wait_for(self, context: Context, input: LotInput) -> Wait:
        incoming = BIDS.for_range(at_least=1, at_most=MAX_BATCH)
        if STATUS.get(context) == OPEN:
            # A new Wait per loop => a new 30-day Timer after every bid.
            return Wait.any_of(incoming, Timer.by_duration(IDLE_LIMIT))
        return Wait.until(incoming)

    def execute(self, context: Context, input: LotInput) -> StepDecision:
        now = datetime.now(timezone.utc).isoformat()
        if context.has_timer_fired():
            # Only end if nothing is waiting in the Channel and still open.
            if STATUS.get(context) == OPEN and BIDS.size(context) == 0:
                STATUS.set(context, ENDED)
                END_REASON.set(context, ENDED_UNSOLD)
                ENDED_AT.set(context, now)
            return go_to(RecordBids, input)

        total = TOTAL_BIDS.get(context)
        for sub in BIDS.results(context):
            total += 1
            index = str((total - 1) // PAGE_SIZE)
            chunk = BID_CHUNKS.get(context, index) or BidChunk()
            chunk.bids.append(
                Bid(total, sub.bid_id, sub.bidder, sub.amount, sub.placed_at)
            )
            BID_CHUNKS.set(context, index, chunk)
        TOTAL_BIDS.set(context, total)

        first_kept = max(0, total - KEEP_BIDS) // PAGE_SIZE
        for key in BID_CHUNKS.get_all_instance_keys(context):
            if int(key) < first_kept:
                BID_CHUNKS.delete(context, key)
        return go_to(RecordBids, input)


class LotAuctionFlow(Flow[LotInput]):
    def __init__(self) -> None:
        self.record_bids = RecordBids()

    def get_steps(self) -> StepList[LotInput]:
        return StepList.start_step(self.record_bids)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            STATUS, END_REASON, END_NOTE, ENDED_AT, TOTAL_BIDS, BID_CHUNKS, BIDS
        )

    @rpc
    def place_bid(self, context: Context, request: BidRequest) -> RPCResult[BidReceipt]:
        amount, problem = validate_bid(request.bidder, request.amount)
        if problem:
            return RPCResult(BidReceipt(False, problem))
        if STATUS.get(context) != OPEN:
            return RPCResult(BidReceipt(False, "The auction has ended."))
        bid_id = uuid4().hex
        BIDS.publish(
            context,
            BidSubmission(
                bid_id, request.bidder.strip(), amount,
                datetime.now(timezone.utc).isoformat(),
            ),
        )
        return RPCResult(BidReceipt(True, "", bid_id))

    @rpc(lock_attributes=(STATUS.lock(),))
    def end_auction(self, context: Context, request: EndRequest) -> RPCResult[EndReceipt]:
        if STATUS.get(context) != OPEN:
            return RPCResult(EndReceipt(False, "The auction has already ended."))
        STATUS.set(context, ENDED)
        END_REASON.set(context, ENDED_BY_SELLER)
        END_NOTE.set(context, request.note)
        ENDED_AT.set(context, datetime.now(timezone.utc).isoformat())
        return RPCResult(EndReceipt(True))


AUCTION_FLOW = LotAuctionFlow()
