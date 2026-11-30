"""Auction lot: one Flow per lot, open until ended by the seller or unsold after 30 idle days."""

from __future__ import annotations

import math
from dataclasses import dataclass
from datetime import timedelta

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

IDLE_LIMIT = timedelta(days=30)  # real business duration; tests skip the Timer instead
PAGE_SIZE = 50
CHUNK_SIZE = PAGE_SIZE  # one archived chunk = one page worth of bids
RETAINED_CHUNKS = 40  # 40 archived chunks + the tail keep at least the newest 2,000 bids
MAX_BIDS_PER_BATCH = 500
INACTIVITY_TIMER = "inactivity"

OPEN, ENDED, UNSOLD = "open", "ended", "unsold"


@dataclass(frozen=True)
class BidRequest:
    bidder: str
    amount_usd: float


@dataclass(frozen=True)
class Bid:
    number: int  # 1-based acceptance order within the lot
    bidder: str
    amount_usd: float


@dataclass(frozen=True)
class BidResult:
    accepted: bool
    reason: str = ""


@dataclass(frozen=True)
class EndResult:
    accepted: bool
    reason: str = ""


@dataclass(frozen=True)
class Ledger:
    """Counts only; the bids themselves live in TAIL and BID_CHUNKS."""

    accepted_count: int = 0
    archived_chunks: int = 0  # chunk i holds bids with index i*50 .. i*50+49 (0-based)
    oldest_retained_index: int = 0  # 0-based index of the oldest bid still kept


@dataclass(frozen=True)
class LotStatus:
    state: str = OPEN
    closing_note: str = ""


@dataclass(frozen=True)
class Wake:
    """Input of the waiting Step. A non-empty outcome means the lot is finishing."""

    outcome: str = ""
    closing_note: str = ""


BIDS = Channel("bids", BidRequest)
END_REQUESTS = Channel("end-requests", str)
LEDGER = Attribute("ledger", Ledger)
TAIL = Attribute("tail-bids", list[Bid])
BID_CHUNKS = AttributeMap("bid-chunks", list[Bid])
LOT_STATUS = Attribute("lot-status", LotStatus)
END_REQUESTED = Attribute("end-requested", bool)


def chunk_key(index: int) -> str:
    return f"{index:012d}"


def validate_bid(request: BidRequest) -> str:
    """Return the refusal reason, or an empty string when the bid is valid."""
    if not isinstance(request.bidder, str) or not request.bidder.strip():
        return "A bid needs a bidder."
    amount = request.amount_usd
    if isinstance(amount, bool) or not isinstance(amount, (int, float)):
        return "The bid amount must be a number of US dollars."
    if not math.isfinite(amount) or amount <= 0:
        return "The bid amount must be a positive number of US dollars."
    return ""


# dex:group group-id:bids group-label:"Bids"
# dex:explanation text:"Wait for bids, the seller's end request, or 30 idle days; record bids in acceptance order."
class AwaitBids(Step[Wake]):
    def wait_for(self, context: Context, input: Wake) -> Wait:
        batch = BIDS.for_range(at_least=1, at_most=MAX_BIDS_PER_BATCH)
        if input.outcome:
            # Only reached when bids were still queued at the end: record them first.
            return Wait.until(batch)
        # Bids are declared first so bids accepted before the end are recorded before it.
        return Wait.any_of(
            batch,
            END_REQUESTS.for_one(),
            Timer.by_duration(IDLE_LIMIT, condition_id=INACTIVITY_TIMER),
        )

    def execute(self, context: Context, input: Wake) -> StepDecision:
        requests = BIDS.results(context)
        if requests:
            self._record(context, requests)
            if input.outcome == ENDED:
                return go_to(FinishLot, input)
            if input.outcome == UNSOLD:
                # A bid raced the 30-day expiry: the lot is open again with a fresh 30 days.
                LOT_STATUS.set(context, LotStatus(OPEN, ""))
            return go_to(AwaitBids, Wake())  # new execution = new 30-day Timer
        if context.has_timer_fired():
            return go_to(FinishLot, Wake(UNSOLD, ""))
        return go_to(FinishLot, Wake(ENDED, END_REQUESTS.results(context)[0]))

    @staticmethod
    def _record(context: Context, requests: list[BidRequest]) -> None:
        ledger = LEDGER.get(context) or Ledger()
        tail = list(TAIL.get(context) or [])
        count, archived, oldest = ledger.accepted_count, ledger.archived_chunks, ledger.oldest_retained_index
        for request in requests:
            count += 1
            tail.append(Bid(count, request.bidder.strip(), request.amount_usd))
            if len(tail) == CHUNK_SIZE:
                BID_CHUNKS.set(context, chunk_key(archived), tail)
                if archived - RETAINED_CHUNKS >= 0:
                    BID_CHUNKS.delete(context, chunk_key(archived - RETAINED_CHUNKS))
                archived += 1
                tail = []
                oldest = max(0, archived - RETAINED_CHUNKS) * CHUNK_SIZE
        TAIL.set(context, tail)
        LEDGER.set(context, Ledger(count, archived, oldest))


# dex:group group-id:closing group-label:"Closing"
# dex:explanation text:"Record how the lot ended and complete, unless a late bid is still queued."
class FinishLot(Step[Wake]):
    def execute(self, context: Context, input: Wake) -> StepDecision:
        LOT_STATUS.set(context, LotStatus(input.outcome, input.closing_note))
        return force_complete_if_channels_empty(
            input.outcome, StepMovement.of(AwaitBids, input), BIDS
        )


class AuctionLotFlow(Flow[Wake]):
    def __init__(self) -> None:
        self.await_bids = AwaitBids()
        self.finish_lot = FinishLot()

    def get_steps(self) -> StepList[Wake]:
        return StepList.start_step(self.await_bids).other_steps(self.finish_lot)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            BIDS, END_REQUESTS, LEDGER, TAIL, BID_CHUNKS, LOT_STATUS, END_REQUESTED
        )

    @rpc
    def place_bid(self, context: Context, request: BidRequest) -> RPCResult[BidResult]:
        reason = validate_bid(request)
        if reason:
            return RPCResult(BidResult(False, reason))
        if END_REQUESTED.get(context):
            return RPCResult(BidResult(False, "The seller has ended this auction."))
        BIDS.publish(context, request)  # no lock: concurrent bidders never conflict
        return RPCResult(BidResult(True))

    @rpc
    def end_auction(self, context: Context, closing_note: str) -> RPCResult[EndResult]:
        if END_REQUESTED.get(context):
            return RPCResult(EndResult(False, "The auction is already being ended."))
        END_REQUESTED.set(context, True)
        END_REQUESTS.publish(context, closing_note)
        return RPCResult(EndResult(True))
