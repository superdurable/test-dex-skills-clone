"""Lot auction process: one Dex Flow per lot (Flow ID = lot id)."""
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation

from dex import (
    Attribute, Channel, Context, Flow, PersistenceSchema, RPCResult, Step,
    StepDecision, StepList, StepOptions, Timer, Wait, dead_end, go_to, rpc,
)

INACTIVITY = timedelta(days=30)
KEEP_BIDS = 2000
MAX_BATCH = 500

OPEN = "OPEN"
ENDED = "ENDED"
BY_SELLER = "ended_by_seller"
UNSOLD = "unsold_no_bids_for_30_days"


@dataclass(frozen=True)
class Bid:
    seq: int          # 1-based acceptance order
    bidder: str
    amount: str       # US dollars, decimal string
    accepted_at: str  # ISO-8601 UTC


@dataclass(frozen=True)
class BidRequest:
    bidder: str | None
    amount: str | None


@dataclass(frozen=True)
class BidReceipt:
    accepted: bool
    reason: str = ""


@dataclass(frozen=True)
class EndReceipt:
    accepted: bool
    reason: str = ""


@dataclass(frozen=True)
class LotEvent:
    kind: str  # "bid" or "end"
    bidder: str = ""
    amount: str = ""
    at: str = ""
    note: str = ""


@dataclass(frozen=True)
class LotStart:
    lot_id: str


@dataclass(frozen=True)
class EndInfo:
    note: str = ""
    ended_at: str = ""


EVENTS = Channel("lot-events", LotEvent)       # bids and the seller's end, in acceptance order
STATUS = Attribute("status", str)               # consumer-owned: OPEN / ENDED
END_REASON = Attribute("end-reason", str)       # consumer-owned
END_INFO = Attribute("end-info", EndInfo)       # consumer-owned
END_REQUESTED = Attribute("end-requested", bool)  # RPC-owned admission gate
BIDS = Attribute("recent-bids", list[Bid])      # newest 2000, oldest first
TOTAL_BIDS = Attribute("total-bids", int)       # all bids ever accepted


def validate_bid(bidder: str | None, amount: str | None) -> tuple[str | None, str]:
    """Return (normalized amount, error). Error is empty when valid."""
    if bidder is None or not str(bidder).strip():
        return None, "a bid needs a bidder"
    if amount is None or not str(amount).strip():
        return None, "a bid needs an amount"
    try:
        value = Decimal(str(amount).strip())
    except (InvalidOperation, ValueError):
        return None, "the amount is not a number"
    if not value.is_finite():
        return None, "the amount is not a finite number"
    if value <= 0:
        return None, "the amount must be positive"
    return format(value.normalize(), "f"), ""


class AwaitLotEvents(Step[LotStart]):
    """Single consumer: records events in order, and restarts the 30 days each loop."""

    def wait_for(self, context: Context, input: LotStart) -> Wait:
        return Wait.any_of(
            EVENTS.for_range(at_least=1, at_most=MAX_BATCH),
            Timer.by_duration(INACTIVITY),
        )

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_load_channels=(EVENTS,))

    def execute(self, context: Context, input: LotStart) -> StepDecision:
        if context.has_timer_fired():
            # A bid or end request that is still pending means the lot is not idle.
            if EVENTS.pending_messages(context) or END_REQUESTED.get(context):
                return go_to(self, input)
            STATUS.set(context, ENDED)
            END_REASON.set(context, UNSOLD)
            END_INFO.set(context, EndInfo("", context_now()))
            return dead_end()

        recent = list(BIDS.get(context) or [])
        total = TOTAL_BIDS.get(context)
        for event in EVENTS.results(context):
            if event.kind == "end":
                BIDS.set(context, recent[-KEEP_BIDS:])
                TOTAL_BIDS.set(context, total)
                STATUS.set(context, ENDED)
                END_REASON.set(context, BY_SELLER)
                END_INFO.set(context, EndInfo(event.note, event.at))
                return dead_end()  # later arrivals were not accepted before the end
            total += 1
            recent.append(Bid(total, event.bidder, event.amount, event.at))
        BIDS.set(context, recent[-KEEP_BIDS:])
        TOTAL_BIDS.set(context, total)
        return go_to(self, input)  # new Wait => new 30-day Timer


def context_now() -> str:
    return datetime.now(timezone.utc).isoformat()


class LotAuctionFlow(Flow[LotStart]):
    def __init__(self) -> None:
        self.await_lot_events = AwaitLotEvents()

    def get_steps(self) -> StepList[LotStart]:
        return StepList.start_step(self.await_lot_events)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            EVENTS, STATUS, END_REASON, END_INFO, END_REQUESTED, BIDS, TOTAL_BIDS
        )

    # Lock-free: concurrent bidders only publish, so none is refused for contention.
    @rpc(timeout=timedelta(seconds=30))
    def place_bid(self, context: Context, request: BidRequest) -> RPCResult[BidReceipt]:
        amount, error = validate_bid(request.bidder, request.amount)
        if error:
            return RPCResult(BidReceipt(False, error))
        if STATUS.get(context) == ENDED or END_REQUESTED.get(context):
            return RPCResult(BidReceipt(False, "the auction has ended"))
        EVENTS.publish(
            context, LotEvent("bid", str(request.bidder).strip(), amount or "", context_now())
        )
        return RPCResult(BidReceipt(True))

    @rpc(timeout=timedelta(seconds=30))
    def end_auction(self, context: Context, note: str) -> RPCResult[EndReceipt]:
        if STATUS.get(context) == ENDED or END_REQUESTED.get(context):
            return RPCResult(EndReceipt(False, "the auction has already ended"))
        END_REQUESTED.set(context, True)
        EVENTS.publish(context, LotEvent("end", at=context_now(), note=note or ""))
        return RPCResult(EndReceipt(True))
