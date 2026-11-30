"""Durable auction state and transitions."""

from dataclasses import dataclass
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
    StepMovement,
    Timer,
    Wait,
    force_complete_if_channels_empty,
    go_to,
    rpc,
)

INACTIVITY = timedelta(days=30)
BIDS_KEPT = 2_000
PAGE_SIZE = 50
BATCH_SIZE = 100
IDLE_TIMER = "inactivity"


@dataclass(frozen=True)
class BidInput:
    bidder: str | None
    amount_usd: str | None


@dataclass(frozen=True)
class Bid:
    bidder: str
    amount_usd: str


@dataclass(frozen=True)
class RecordedBid:
    sequence: int
    bidder: str
    amount_usd: str


@dataclass(frozen=True)
class BidCommand:
    bid: Bid
    submitted_at: datetime


@dataclass(frozen=True)
class SellerClose:
    note: str


@dataclass(frozen=True)
class AuctionCommand:
    bid: BidCommand | None = None
    close: SellerClose | None = None


@dataclass(frozen=True)
class Closure:
    reason: Literal["seller", "unsold"]
    note: str | None = None


@dataclass(frozen=True)
class Admission:
    accepted: bool
    reason: str | None = None


COMMANDS = Channel("auction-commands", AuctionCommand)
BIDS = AttributeMap("bids", RecordedBid)
BID_COUNT = Attribute("bid-count", int)
LAST_ACTIVITY = Attribute("last-activity", datetime)
SELLER_CLOSE = Attribute("seller-close", SellerClose)


def validate_bid(input: BidInput) -> Bid:
    if not isinstance(input.bidder, str) or not input.bidder.strip():
        raise ValueError("A bidder is required.")
    bidder = input.bidder.strip()
    if len(bidder.encode("utf-8")) > 1024:
        raise ValueError("The bidder ID exceeds 1,024 UTF-8 bytes.")
    if not isinstance(input.amount_usd, str):
        raise ValueError("The USD amount must be a finite positive number.")
    amount_text = input.amount_usd.strip()
    if len(amount_text) > 128:
        raise ValueError("The USD amount exceeds 128 characters.")
    try:
        amount = Decimal(amount_text)
    except InvalidOperation:
        raise ValueError("The USD amount must be a finite positive number.") from None
    if not amount.is_finite() or amount <= 0:
        raise ValueError("The USD amount must be a finite positive number.")
    return Bid(bidder, str(amount))


def validate_note(note: str) -> str:
    if not isinstance(note, str) or not note.strip():
        raise ValueError("A closing note is required.")
    if len(note.encode("utf-8")) > 4096:
        raise ValueError("The closing note exceeds 4,096 UTF-8 bytes.")
    return note


# dex:group group-id:open group-label:"Open auction"
# dex:explanation text:"Wait for bid activity or a closing request and record bids in acceptance order."
class AwaitAuctionActivity(Step[bool | None]):
    def wait_for(self, context: Context, input: bool | None) -> Wait:
        if input:
            # The conditional close already observed more work. An immediate
            # drain also handles a server recheck with an empty batch.
            return Wait.until(COMMANDS.at_most(BATCH_SIZE))
        last_activity = LAST_ACTIVITY.get(context) or context.flow_started_at
        remaining = last_activity + INACTIVITY - datetime.now(timezone.utc)
        duration = timedelta(seconds=max(0, ceil(remaining.total_seconds())))
        return Wait.any_of(
            COMMANDS.for_range(at_least=1, at_most=BATCH_SIZE),
            Timer.by_duration(duration, condition_id=IDLE_TIMER),
        )

    def execute(self, context: Context, input: bool | None) -> StepDecision:
        if context.has_timer_fired():
            return go_to(EndAuction, Closure("unsold"))

        previous_count = BID_COUNT.get(context)
        sequence = previous_count
        last_activity = LAST_ACTIVITY.get(context) or context.flow_started_at
        closing = SELLER_CLOSE.get(context)
        for command in COMMANDS.results(context):
            if command.close is not None:
                if closing is None:
                    closing = command.close
                    SELLER_CLOSE.set(context, closing)
                continue

            accepted = command.bid
            assert accepted is not None
            sequence += 1
            bid = RecordedBid(sequence, accepted.bid.bidder, accepted.bid.amount_usd)
            BIDS.set(context, str(sequence), bid)
            if sequence > BIDS_KEPT:
                BIDS.delete(context, str(sequence - BIDS_KEPT))
            last_activity = max(last_activity, accepted.submitted_at)

        if sequence != previous_count:
            BID_COUNT.set(context, sequence)
            LAST_ACTIVITY.set(context, last_activity)
        if closing is not None:
            return go_to(EndAuction, Closure("seller", closing.note))
        return go_to(AwaitAuctionActivity, None)


# dex:group group-id:end group-label:"End auction"
# dex:explanation text:"End the auction once all accepted bids have been recorded."
class EndAuction(Step[Closure]):
    def execute(self, context: Context, input: Closure) -> StepDecision:
        return force_complete_if_channels_empty(
            input, StepMovement.of(AwaitAuctionActivity, True), COMMANDS
        )


class LotAuction(Flow[bool | None]):
    def __init__(self) -> None:
        self.await_activity = AwaitAuctionActivity()
        self.end_auction = EndAuction()

    def get_steps(self) -> StepList[bool | None]:
        return StepList.start_step(self.await_activity).other_steps(self.end_auction)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(COMMANDS, BIDS, BID_COUNT, LAST_ACTIVITY, SELLER_CLOSE)

    @rpc(is_transactional=True)
    def place_bid(self, context: Context, input: BidInput) -> RPCResult[Admission]:
        try:
            bid = validate_bid(input)
        except ValueError as error:
            return RPCResult(Admission(False, str(error)))
        if SELLER_CLOSE.get(context) is not None:
            return RPCResult(Admission(False, "The seller is closing this auction."))
        command = BidCommand(bid, datetime.now(timezone.utc))
        COMMANDS.publish(context, AuctionCommand(bid=command))
        return RPCResult(Admission(True))

    @rpc(is_transactional=True)
    def request_close(self, context: Context, note: str) -> RPCResult[Admission]:
        try:
            note = validate_note(note)
        except ValueError as error:
            return RPCResult(Admission(False, str(error)))
        if SELLER_CLOSE.get(context) is not None:
            return RPCResult(Admission(False, "The seller is already closing this auction."))
        COMMANDS.publish(context, AuctionCommand(close=SellerClose(note)))
        return RPCResult(Admission(True))
