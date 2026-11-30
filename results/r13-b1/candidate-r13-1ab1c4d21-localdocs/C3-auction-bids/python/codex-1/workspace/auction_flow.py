"""Dex process and durable state for a single auction lot."""

from dataclasses import dataclass, replace
from datetime import datetime, timedelta, timezone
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
BID_RETENTION = 2_000
PAGE_SIZE = 50


@dataclass(frozen=True)
class BidRequest:
    bidder: str | None
    amount_usd: str | None


@dataclass(frozen=True)
class Bid:
    sequence: int
    bidder: str
    amount_usd: str
    accepted_at: datetime


@dataclass(frozen=True)
class BidReply:
    accepted: bool
    reason: str | None = None
    bid: Bid | None = None


@dataclass(frozen=True)
class Ending:
    reason: Literal["seller", "inactivity_unsold"]
    ended_at: datetime
    note: str | None = None


@dataclass(frozen=True)
class CloseReply:
    closed: bool
    ending: Ending


@dataclass(frozen=True)
class AuctionState:
    inactivity_deadline: datetime
    last_sequence: int = 0
    ending: Ending | None = None

    def ending_at(self, now: datetime) -> Ending | None:
        if self.ending is not None:
            return self.ending
        if now >= self.inactivity_deadline:
            return Ending("inactivity_unsold", self.inactivity_deadline)
        return None


AUCTION = Attribute("auction", AuctionState)
BIDS = AttributeMap("bids", Bid)
SELLER_CLOSED = Channel("seller-closed", type(None))


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def bid_slot(sequence: int) -> str:
    return str((sequence - 1) % BID_RETENTION)


def validate_bid(request: BidRequest) -> tuple[str, Decimal] | BidReply:
    if not isinstance(request.bidder, str) or not request.bidder.strip():
        return BidReply(False, "A bidder is required.")
    try:
        amount = Decimal(request.amount_usd) if isinstance(request.amount_usd, str) else None
    except InvalidOperation:
        amount = None
    if amount is None or not amount.is_finite() or amount <= 0:
        return BidReply(False, "The USD amount must be a positive finite number.")
    return request.bidder, amount


# dex:group group-id:open group-label:"Open auction"
# dex:explanation text:"Wait for the seller to close the lot or for 30 days without an accepted bid."
class AwaitAuctionEnd(Step[None]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(AUCTION.lock(),))

    def wait_for(self, context: Context, input: None) -> Wait:
        state = AUCTION.get(context)
        remaining = state.inactivity_deadline - utc_now()
        seconds = max(0, ceil(remaining.total_seconds()))
        return Wait.any_of(
            SELLER_CLOSED.for_one(),
            Timer.by_duration(timedelta(seconds=seconds), condition_id="auction-idle"),
        )

    def execute(self, context: Context, input: None) -> StepDecision:
        state = AUCTION.get(context)
        ending = state.ending_at(utc_now())
        if ending is None:
            return go_to(AwaitAuctionEnd, None)
        if state.ending is None:
            AUCTION.set(context, replace(state, ending=ending))
        return graceful_complete(ending)


class AuctionFlow(Flow[None]):
    def __init__(self) -> None:
        self.await_auction_end = AwaitAuctionEnd()

    def get_steps(self) -> StepList[None]:
        return StepList.start_step(self.await_auction_end)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(AUCTION, BIDS, SELLER_CLOSED)

    @rpc(lock_attributes=(AUCTION.lock(),))
    def place_bid(self, context: Context, input: BidRequest) -> RPCResult[BidReply]:
        validated = validate_bid(input)
        if isinstance(validated, BidReply):
            return RPCResult(validated)

        state = AUCTION.get(context)
        now = utc_now()
        ending = state.ending_at(now)
        if ending is not None:
            return RPCResult(BidReply(False, f"The auction ended ({ending.reason})."))

        bidder, amount = validated
        bid = Bid(state.last_sequence + 1, bidder, str(amount), now)
        BIDS.set(context, bid_slot(bid.sequence), bid)
        AUCTION.set(context, AuctionState(now + INACTIVITY, bid.sequence))
        return RPCResult(BidReply(True, bid=bid))

    @rpc(lock_attributes=(AUCTION.lock(),))
    def close_auction(self, context: Context, note: str) -> RPCResult[CloseReply]:
        state = AUCTION.get(context)
        now = utc_now()
        ending = state.ending_at(now)
        if ending is not None:
            return RPCResult(CloseReply(False, ending))

        ending = Ending("seller", now, note)
        AUCTION.set(context, replace(state, ending=ending))
        SELLER_CLOSED.publish(context, None)
        return RPCResult(CloseReply(True, ending))
