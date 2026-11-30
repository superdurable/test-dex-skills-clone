"""Durable process for a single auction lot."""

from dataclasses import dataclass, replace
from datetime import UTC, datetime, timedelta
from decimal import Decimal, InvalidOperation
from math import ceil
from typing import Literal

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
    graceful_complete,
    rpc,
)

INACTIVITY = timedelta(days=30)
RETAINED_BIDS = 2_000
PAGE_SIZE = 50


@dataclass(frozen=True)
class BidRequest:
    bidder: str | None = None
    amount_usd: str | None = None


@dataclass(frozen=True)
class Bid:
    sequence: int
    bidder: str
    amount_usd: str
    accepted_at: datetime


@dataclass(frozen=True)
class BidDecision:
    accepted: bool
    reason: str | None = None
    bid: Bid | None = None


@dataclass(frozen=True)
class Closure:
    reason: Literal["seller", "inactivity"]
    ended_at: datetime
    note: str | None = None
    outcome: Literal["unsold"] | None = None


@dataclass(frozen=True)
class AuctionState:
    last_sequence: int
    idle_deadline: datetime
    closure: Closure | None = None


@dataclass(frozen=True)
class CloseDecision:
    ended_by_request: bool
    closure: Closure


@dataclass(frozen=True)
class AuctionStatus:
    status: Literal["open", "ended"]
    accepted_bid_count: int
    idle_deadline: datetime
    closure: Closure | None


STATE = Attribute("auction-state", AuctionState, writes_require_lock=True)
BIDS = AttributeMap("bids", Bid, writes_require_lock=STATE)
SELLER_CLOSED = Channel("seller-closed", bool)
ADMISSION_LOCK = STATE.lock()


def bid_slot(sequence: int) -> str:
    return str((sequence - 1) % RETAINED_BIDS)


def parse_bid(request: BidRequest) -> tuple[str, str]:
    if not isinstance(request.bidder, str) or not request.bidder.strip():
        raise ValueError("A bidder is required.")
    try:
        amount = Decimal(request.amount_usd) if isinstance(request.amount_usd, str) else None
    except InvalidOperation:
        amount = None
    if amount is None or not amount.is_finite() or amount <= 0:
        raise ValueError("The amount in US dollars must be a positive finite number.")
    return request.bidder.strip(), str(amount)


def current_state(context: Context) -> AuctionState:
    state = STATE.get(context)
    if state is None:
        return AuctionState(0, context.flow_started_at + INACTIVITY)
    return state


def closure_at(state: AuctionState, now: datetime) -> Closure | None:
    if state.closure is not None:
        return state.closure
    if now >= state.idle_deadline:
        return Closure("inactivity", state.idle_deadline, outcome="unsold")
    return None


# dex:group group-id:auction group-label:"Auction"
# dex:explanation text:"Wait for a seller close or the inactivity deadline, then check the latest committed auction state."
class AwaitAuctionEnd(Step[None]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(ADMISSION_LOCK,))

    def wait_for(self, context: Context, input: None) -> Wait:
        state = current_state(context)
        seconds = ceil((state.idle_deadline - datetime.now(UTC)).total_seconds())
        return Wait.any_of(
            SELLER_CLOSED.for_one(),
            Timer.by_duration(timedelta(seconds=max(1, seconds))),
        )

    def execute(self, context: Context, input: None) -> StepDecision:
        state = current_state(context)
        closure = closure_at(state, datetime.now(UTC))
        if closure is None:
            return go_to(AwaitAuctionEnd, None)
        if state.closure is None:
            STATE.set(context, replace(state, closure=closure))
        return graceful_complete(closure)


class LotAuction(Flow[None]):
    def __init__(self) -> None:
        self.await_end = AwaitAuctionEnd()

    def get_steps(self) -> StepList[None]:
        return StepList.start_step(self.await_end)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATE, BIDS, SELLER_CLOSED)

    @rpc(lock_attributes=(ADMISSION_LOCK,))
    def place_bid(self, context: Context, input: BidRequest) -> RPCResult[BidDecision]:
        try:
            bidder, amount = parse_bid(input)
        except ValueError as error:
            return RPCResult(BidDecision(False, str(error)))

        state = current_state(context)
        now = datetime.now(UTC)
        if closure_at(state, now) is not None:
            return RPCResult(BidDecision(False, "The auction has ended."))

        bid = Bid(state.last_sequence + 1, bidder, amount, now)
        BIDS.set(context, bid_slot(bid.sequence), bid)
        STATE.set(context, AuctionState(bid.sequence, now + INACTIVITY))
        return RPCResult(BidDecision(True, bid=bid))

    @rpc(lock_attributes=(ADMISSION_LOCK,))
    def end_auction(self, context: Context, input: str) -> RPCResult[CloseDecision]:
        state = current_state(context)
        now = datetime.now(UTC)
        closure = closure_at(state, now)
        if closure is not None:
            return RPCResult(CloseDecision(False, closure))

        closure = Closure("seller", now, input)
        STATE.set(context, replace(state, closure=closure))
        SELLER_CLOSED.publish(context, True)
        return RPCResult(CloseDecision(True, closure))

    @rpc
    def get_status(self, context: Context) -> RPCResult[AuctionStatus]:
        state = current_state(context)
        closure = closure_at(state, datetime.now(UTC))
        return RPCResult(AuctionStatus(
            "open" if closure is None else "ended",
            state.last_sequence,
            state.idle_deadline,
            closure,
        ))
