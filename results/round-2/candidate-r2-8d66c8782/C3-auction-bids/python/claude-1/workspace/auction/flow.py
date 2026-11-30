"""One auction lot as one durable Dex Flow.

Lifecycle: the lot is open until the seller closes it or 30 days pass without a
bid. Bids are validated and published to a Channel by an RPC; a single waiting
Step consumes them in batches and appends them to a sequentially chunked
AttributeMap that keeps only the most recent bids.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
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
    StepOptions,
    Timer,
    Wait,
    force_complete_if_channels_empty,
    go_to,
    graceful_complete,
    rpc,
)

INACTIVITY_WINDOW = timedelta(days=30)
INACTIVITY_TIMER_ID = "inactivity-window"
PAGE_SIZE = 50  # one chunk == one page of bids
RETAINED_BIDS = 2000
RETAINED_ARCHIVED_CHUNKS = RETAINED_BIDS // PAGE_SIZE  # 40 archived + 1 current >= 2000
MAX_BIDS_PER_BATCH = 500
CURRENT = "current"

STATUS_OPEN = "open"
STATUS_ENDED = "ended"
OUTCOME_CLOSED_BY_SELLER = "closed_by_seller"
OUTCOME_UNSOLD = "unsold"


@dataclass(frozen=True)
class BidRequest:
    """What a bidder submits. Fields are lenient so the RPC can explain a refusal."""

    bidder: str | None = None
    amount_usd: float | None = None


@dataclass(frozen=True)
class BidReceipt:
    accepted: bool
    reason: str = ""


@dataclass(frozen=True)
class CloseRequest:
    note: str = ""


@dataclass(frozen=True)
class Bid:
    sequence: int
    bidder: str
    amount_usd: float


@dataclass(frozen=True)
class BidMessage:
    bidder: str
    amount_usd: float


@dataclass
class BidChunk:
    bids: list[Bid] = field(default_factory=list)


@dataclass
class LedgerState:
    next_sequence: int = 1
    newest_archived_token: str = ""
    oldest_retained_token: str = ""
    waits_started: int = 0  # number of AwaitActivity executions (used by test tooling)


@dataclass(frozen=True)
class LotResult:
    status: str
    outcome: str
    closing_note: str = ""


@dataclass(frozen=True)
class Ending:
    outcome: str
    closing_note: str = ""


BIDS = Channel("bids", BidMessage)
CLOSE_REQUESTS = Channel("close-requests", CloseRequest)
LEDGER = Attribute("ledger", LedgerState)
LOT_RESULT = Attribute("lot-result", LotResult)
BID_CHUNKS = AttributeMap("bid-chunks", BidChunk)

LOAD_CURRENT_CHUNK = StepOptions(execute_load_attribute_map_instances=(BID_CHUNKS.load(CURRENT),))


def chunk_token(first_sequence: int) -> str:
    return f"{first_sequence:020d}"


def validate_bid(request: BidRequest) -> str:
    """Return a refusal reason, or "" when the bid is valid."""
    if request.bidder is None or not request.bidder.strip():
        return "A bid needs a bidder."
    amount = request.amount_usd
    if amount is None or isinstance(amount, bool) or not isinstance(amount, (int, float)):
        return "A bid needs an amount in US dollars."
    if not math.isfinite(amount) or amount <= 0:
        return "The bid amount must be greater than zero dollars."
    return ""


def append_bids(context: Context, messages: list[BidMessage]) -> None:
    """Append bids to the current chunk, archive full chunks, prune old ones.

    Caller loaded BID_CHUNKS["current"]. Everything commits with the Step.
    """
    if not messages:
        return
    ledger = LEDGER.get(context) or LedgerState()
    current = BID_CHUNKS.get(context, CURRENT) or BidChunk()
    for message in messages:
        if len(current.bids) == PAGE_SIZE:
            first = current.bids[0].sequence
            token = chunk_token(first)
            BID_CHUNKS.set(context, token, current)
            ledger.newest_archived_token = token
            expired = first - RETAINED_ARCHIVED_CHUNKS * PAGE_SIZE
            if expired >= 1:
                BID_CHUNKS.delete(context, chunk_token(expired))
            oldest = max(1, first - (RETAINED_ARCHIVED_CHUNKS - 1) * PAGE_SIZE)
            ledger.oldest_retained_token = chunk_token(oldest)
            current = BidChunk()
        current.bids.append(Bid(ledger.next_sequence, message.bidder, message.amount_usd))
        ledger.next_sequence += 1
    BID_CHUNKS.set(context, CURRENT, current)
    LEDGER.set(context, ledger)


# dex:group group-id:bidding group-label:"Bidding"
# dex:explanation text:"Wait for bids, a seller close, or 30 quiet days; record each batch of bids."
class AwaitActivity(Step[None]):
    def get_step_options(self) -> StepOptions:
        return LOAD_CURRENT_CHUNK

    def wait_for(self, context: Context, input: None) -> Wait:
        # Bids are declared first so queued bids are recorded before a close.
        # The Timer is created fresh on every loop, which restarts the 30 days.
        return Wait.any_of(
            BIDS.for_range(at_least=1, at_most=MAX_BIDS_PER_BATCH),
            CLOSE_REQUESTS.for_one(),
            Timer.by_duration(INACTIVITY_WINDOW, condition_id=INACTIVITY_TIMER_ID),
        )

    def execute(self, context: Context, input: None) -> StepDecision:
        ledger = LEDGER.get(context) or LedgerState()
        ledger.waits_started += 1
        LEDGER.set(context, ledger)
        append_bids(context, list(BIDS.results(context)))
        closes = CLOSE_REQUESTS.results(context)
        if closes:
            return go_to(EndLot, Ending(OUTCOME_CLOSED_BY_SELLER, closes[0].note))
        if context.has_timer_fired():
            return go_to(EndLot, Ending(OUTCOME_UNSOLD))
        return go_to(AwaitActivity, None)


# dex:group group-id:ending group-label:"Ending"
# dex:explanation text:"Record bids still queued, mark the lot ended, and complete once no bid is queued."
class EndLot(Step[Ending]):
    def get_step_options(self) -> StepOptions:
        return LOAD_CURRENT_CHUNK

    def wait_for(self, context: Context, input: Ending) -> Wait:
        # No lower bound: completes at once and takes whatever is queued now.
        return Wait.until(BIDS.at_most(MAX_BIDS_PER_BATCH))

    def execute(self, context: Context, input: Ending) -> StepDecision:
        append_bids(context, list(BIDS.results(context)))
        LOT_RESULT.set(context, LotResult(STATUS_ENDED, input.outcome, input.closing_note))
        # A bid accepted after this Step began waiting is still queued: go around again.
        return force_complete_if_channels_empty(
            input.outcome, StepMovement.of(EndLot, input), BIDS
        )


class AuctionLotFlow(Flow[None]):
    """One lot. The Flow ID is the lot ID."""

    def __init__(self) -> None:
        self.await_activity = AwaitActivity()
        self.end_lot = EndLot()

    def get_steps(self) -> StepList[None]:
        return StepList.start_step(self.await_activity).other_steps(self.end_lot)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(BIDS, CLOSE_REQUESTS, LEDGER, LOT_RESULT, BID_CHUNKS)

    @rpc
    def place_bid(self, context: Context, request: BidRequest) -> RPCResult[BidReceipt]:
        """Refuse an invalid bid now; otherwise queue it. No locks, so bids never collide."""
        reason = validate_bid(request)
        if reason:
            return RPCResult(BidReceipt(False, reason))
        BIDS.publish(context, BidMessage(request.bidder.strip(), float(request.amount_usd)))
        return RPCResult(BidReceipt(True))

    @rpc
    def close_lot(self, context: Context, request: CloseRequest) -> RPCResult[BidReceipt]:
        CLOSE_REQUESTS.publish(context, request)
        return RPCResult(BidReceipt(True))
