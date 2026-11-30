from dataclasses import dataclass, replace
from datetime import UTC, datetime, timedelta
from decimal import Decimal, InvalidOperation
from math import ceil
from typing import Literal

from dex import (
    Attribute,
    AttributeMap,
    Context,
    Flow,
    PersistenceSchema,
    RPCResult,
    Step,
    StepDecision,
    StepList,
    StepMovement,
    StepOptions,
    Timer,
    Wait,
    force_complete,
    go_to,
    rpc,
)

INACTIVITY = timedelta(days=30)
BID_RETENTION = 2_000


@dataclass(frozen=True)
class AuctionEnd:
    reason: Literal["seller_closed", "inactivity_unsold"]
    ended_at: datetime
    note: str | None = None


@dataclass(frozen=True)
class AuctionState:
    inactive_at: datetime
    latest_sequence: int = 0
    end: AuctionEnd | None = None


@dataclass(frozen=True)
class BidRequest:
    bidder: str | None = None
    amount_usd: str | int | float | None = None


@dataclass(frozen=True)
class Bid:
    sequence: int
    bidder: str
    amount_usd: str
    accepted_at: datetime


@dataclass(frozen=True)
class BidResult:
    accepted: bool
    reason: str | None = None
    bid: Bid | None = None


@dataclass(frozen=True)
class CloseRequest:
    note: str


@dataclass(frozen=True)
class CloseResult:
    closed: bool
    reason: str | None = None
    end: AuctionEnd | None = None


AUCTION = Attribute("auction", AuctionState)
BIDS = AttributeMap("bids", Bid)


def bid_slot(sequence: int) -> str:
    return str((sequence - 1) % BID_RETENTION)


def validate_bid(request: BidRequest) -> tuple[str, str]:
    bidder = request.bidder
    if not isinstance(bidder, str) or not bidder.strip():
        raise ValueError("Bidder is required.")

    amount_usd = request.amount_usd
    if type(amount_usd) not in (str, int, float):
        raise ValueError("Amount must be a positive US dollar value.")
    try:
        amount = Decimal(str(amount_usd))
    except InvalidOperation:
        raise ValueError("Amount must be a positive US dollar value.") from None
    if not amount.is_finite() or amount <= 0:
        raise ValueError("Amount must be a positive US dollar value.")
    return bidder.strip(), str(amount)


def inactivity_end(state: AuctionState) -> AuctionEnd:
    return AuctionEnd("inactivity_unsold", state.inactive_at)


# dex:group group-id:open group-label:"Open"
# dex:explanation text:"Wait for inactivity and check the current deadline before ending the auction."
class WatchInactivity(Step[None]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(AUCTION.lock(),))

    def wait_for(self, context: Context, input: None) -> Wait:
        remaining = AUCTION.get(context).inactive_at - datetime.now(UTC)
        if remaining <= timedelta(0):
            return Wait.skip_immediately()
        return Wait.until(Timer.by_duration(timedelta(seconds=ceil(remaining.total_seconds()))))

    def execute(self, context: Context, input: None) -> StepDecision:
        state = AUCTION.get(context)
        if state.end is not None:
            return force_complete(state.end)
        if datetime.now(UTC) < state.inactive_at:
            return go_to(WatchInactivity, None)

        end = inactivity_end(state)
        AUCTION.set(context, replace(state, end=end))
        return force_complete(end)


# dex:group group-id:end group-label:"Ended"
# dex:explanation text:"Complete the run with the recorded auction outcome."
class FinishAuction(Step[None]):
    def execute(self, context: Context, input: None) -> StepDecision:
        return force_complete(AUCTION.get(context).end)


class AuctionFlow(Flow[None]):
    def __init__(self) -> None:
        self.watch_inactivity = WatchInactivity()
        self.finish_auction = FinishAuction()

    def get_steps(self) -> StepList[None]:
        return StepList.start_step(self.watch_inactivity).other_steps(self.finish_auction)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(AUCTION, BIDS)

    @rpc(lock_attributes=(AUCTION.lock(),))
    def place_bid(self, context: Context, input: BidRequest) -> RPCResult[BidResult]:
        try:
            bidder, amount = validate_bid(input)
        except ValueError as error:
            return RPCResult(BidResult(False, str(error)))

        state = AUCTION.get(context)
        if state.end is not None:
            return RPCResult(BidResult(False, "Auction has ended."))
        now = datetime.now(UTC)
        if now >= state.inactive_at:
            AUCTION.set(context, replace(state, end=inactivity_end(state)))
            return RPCResult(
                BidResult(False, "Auction has ended."),
                next_steps=(StepMovement.of(FinishAuction, None),),
                canceling_steps=(WatchInactivity,),
            )

        bid = Bid(state.latest_sequence + 1, bidder, amount, now)
        BIDS.set(context, bid_slot(bid.sequence), bid)
        AUCTION.set(context, AuctionState(now + INACTIVITY, bid.sequence))
        return RPCResult(BidResult(True, bid=bid))

    @rpc(lock_attributes=(AUCTION.lock(),))
    def close_auction(self, context: Context, input: CloseRequest) -> RPCResult[CloseResult]:
        if not input.note.strip():
            return RPCResult(CloseResult(False, "Closing note is required."))

        state = AUCTION.get(context)
        if state.end is not None:
            return RPCResult(CloseResult(False, "Auction has ended.", state.end))
        now = datetime.now(UTC)
        if now >= state.inactive_at:
            end = inactivity_end(state)
            result = CloseResult(False, "Auction has ended.", end)
        else:
            end = AuctionEnd("seller_closed", now, input.note)
            result = CloseResult(True, end=end)
        AUCTION.set(context, replace(state, end=end))
        return RPCResult(
            result,
            next_steps=(StepMovement.of(FinishAuction, None),),
            canceling_steps=(WatchInactivity,),
        )
