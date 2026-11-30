"""One lot, one durable Flow.

Bids and the seller's end request are published to a single FIFO Channel by
RPCs that never lock anything, so concurrent bidders never conflict. One
waiting Step consumes the Channel in batches, numbers the bids in acceptance
order and appends them to a sequentially chunked AttributeMap that keeps only
the newest bids. The same wait races the 30-day inactivity Timer.
"""

from dataclasses import dataclass, field
from datetime import timedelta
from decimal import Decimal, InvalidOperation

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
    rpc,
)

INACTIVITY_WINDOW = timedelta(days=30)
INACTIVITY_TIMER_ID = "inactivity"
CHUNK_SIZE = 50  # one page of the reader
RETAINED_BIDS = 2000  # newest bids kept (and shown)
MAX_BATCH = 200  # events consumed per Step execution

KIND_BID = "bid"
KIND_END = "end"
ENDED_BY_SELLER = "ended_by_seller"
UNSOLD = "unsold_no_bids_for_30_days"
CURRENT_CHUNK = "current"


def chunk_first_seq(seq: int) -> int:
    return ((seq - 1) // CHUNK_SIZE) * CHUNK_SIZE + 1


def chunk_key(first_seq: int, total_bids: int) -> str:
    """Instance key of the chunk starting at ``first_seq`` when ``total_bids`` exist."""
    if first_seq == (total_bids // CHUNK_SIZE) * CHUNK_SIZE + 1:
        return CURRENT_CHUNK
    return f"{first_seq:012d}"


@dataclass(frozen=True)
class BidRequest:
    bidder: str
    amount: str  # US dollars, decimal string such as "125.50"


@dataclass(frozen=True)
class BidReceipt:
    accepted: bool
    reason: str = ""


@dataclass(frozen=True)
class EndRequest:
    note: str = ""


@dataclass(frozen=True)
class EndReceipt:
    accepted: bool
    reason: str = ""


@dataclass(frozen=True)
class LotEvent:
    kind: str
    bidder: str = ""
    amount: str = ""
    note: str = ""


@dataclass(frozen=True)
class Bid:
    seq: int
    bidder: str
    amount: str


@dataclass(frozen=True)
class BidChunk:
    bids: list[Bid] = field(default_factory=list)


@dataclass(frozen=True)
class Ledger:
    total_bids: int = 0
    oldest_chunk_first: int = 1  # first sequence of the oldest chunk still stored
    waits_started: int = 0  # AwaitLotEvents executions finished (to address its Timer)


@dataclass(frozen=True)
class PendingEnd:
    """reason "" means the lot is open."""

    reason: str = ""
    note: str = ""


@dataclass(frozen=True)
class LotOutcome:
    reason: str
    note: str
    total_bids: int


def validate_bid(bidder: str, amount: str) -> tuple[str, str]:
    """Return (canonical amount, "") for a valid bid or ("", reason)."""
    if not isinstance(bidder, str) or not bidder.strip():
        return "", "bidder is required"
    try:
        value = Decimal(str(amount).strip())
    except (InvalidOperation, ValueError):
        return "", "amount must be a number of US dollars"
    if not value.is_finite() or value <= 0:
        return "", "amount must be greater than zero"
    if value != value.quantize(Decimal("0.01")):
        return "", "amount cannot have fractions of a cent"
    return f"{value:.2f}", ""


EVENTS = Channel("lot-events", LotEvent)
LEDGER = Attribute("ledger", Ledger)
END_REQUEST = Attribute("end-request", EndRequest)
CHUNKS = AttributeMap("bid-chunks", BidChunk)


# dex:group group-id:bidding group-label:"Bidding"
# dex:explanation text:"Wait for bids or the seller's end request, record bids in order, and restart the 30-day inactivity timer."
class AwaitLotEvents(Step[PendingEnd]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_load_attribute_map_instances=(CHUNKS.load(CURRENT_CHUNK),),
        )

    def wait_for(self, context: Context, input: PendingEnd) -> Wait:
        batch = EVENTS.for_range(at_least=1, at_most=MAX_BATCH)
        if input.reason:
            return Wait.until(batch)  # draining before the lot closes
        return Wait.any_of(
            batch,
            Timer.by_duration(INACTIVITY_WINDOW, condition_id=INACTIVITY_TIMER_ID),
        )

    def execute(self, context: Context, input: PendingEnd) -> StepDecision:
        events = EVENTS.results(context)
        ledger = LEDGER.get(context) or Ledger()
        if not events:
            # Only the inactivity Timer can complete a wait with no events.
            LEDGER.set(context, _count_wait(ledger))
            return go_to(EndLot, PendingEnd(UNSOLD, ""))

        current = CHUNKS.get(context, CURRENT_CHUNK) or BidChunk()
        bids = list(current.bids)
        total = ledger.total_bids
        end_note: str | None = None
        for event in events:  # channel order is acceptance order
            if event.kind == KIND_BID:
                total += 1
                bids.append(Bid(total, event.bidder, event.amount))
                if len(bids) == CHUNK_SIZE:
                    CHUNKS.set(context, f"{bids[0].seq:012d}", BidChunk(bids))
                    bids = []
            elif event.kind == KIND_END and end_note is None:
                end_note = event.note
        CHUNKS.set(context, CURRENT_CHUNK, BidChunk(bids))

        oldest = ledger.oldest_chunk_first
        current_first = (total // CHUNK_SIZE) * CHUNK_SIZE + 1
        while oldest < current_first and oldest + CHUNK_SIZE - 1 <= total - RETAINED_BIDS:
            CHUNKS.delete(context, f"{oldest:012d}")
            oldest += CHUNK_SIZE
        LEDGER.set(context, _count_wait(Ledger(total, oldest, ledger.waits_started)))

        if end_note is not None:
            return go_to(EndLot, PendingEnd(ENDED_BY_SELLER, end_note))
        if input.reason:
            return go_to(EndLot, input)
        return go_to(AwaitLotEvents, PendingEnd())


def _count_wait(ledger: Ledger) -> Ledger:
    return Ledger(ledger.total_bids, ledger.oldest_chunk_first, ledger.waits_started + 1)


# dex:group group-id:closing group-label:"Closing"
# dex:explanation text:"End the lot once no accepted bid is still waiting to be recorded; otherwise go back and record it."
class EndLot(Step[PendingEnd]):
    def execute(self, context: Context, input: PendingEnd) -> StepDecision:
        ledger = LEDGER.get(context) or Ledger()
        outcome = LotOutcome(input.reason, input.note, ledger.total_bids)
        # A bid published after the wait committed reopens the lot (unsold) or is
        # recorded before closing (seller ended). Either way no accepted bid is lost.
        resume = input if input.reason == ENDED_BY_SELLER else PendingEnd()
        return force_complete_if_channels_empty(
            outcome, StepMovement.of(AwaitLotEvents, resume), EVENTS
        )


class AuctionFlow(Flow[PendingEnd]):
    def __init__(self) -> None:
        self.await_lot_events = AwaitLotEvents()
        self.end_lot_step = EndLot()

    def get_steps(self) -> StepList[PendingEnd]:
        return StepList.start_step(self.await_lot_events).other_steps(self.end_lot_step)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(EVENTS, LEDGER, END_REQUEST, CHUNKS)

    @rpc
    def place_bid(self, context: Context, request: BidRequest) -> RPCResult[BidReceipt]:
        amount, problem = validate_bid(request.bidder, request.amount)
        if problem:
            return RPCResult(BidReceipt(False, problem))
        if END_REQUEST.get(context) is not None:
            return RPCResult(BidReceipt(False, "the lot has ended"))
        EVENTS.publish(context, LotEvent(KIND_BID, request.bidder.strip(), amount))
        return RPCResult(BidReceipt(True))

    @rpc(lock_attributes=(END_REQUEST.lock(),))
    def end_lot(self, context: Context, request: EndRequest) -> RPCResult[EndReceipt]:
        if END_REQUEST.get(context) is not None:
            return RPCResult(EndReceipt(False, "the lot has already been ended"))
        END_REQUEST.set(context, request)
        EVENTS.publish(context, LotEvent(KIND_END, note=request.note))
        return RPCResult(EndReceipt(True))
