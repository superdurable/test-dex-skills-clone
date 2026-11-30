"""One lot, one durable Flow: bids in, newest-first pages out."""

from __future__ import annotations

from dataclasses import dataclass, field, replace
from datetime import timedelta
from decimal import Decimal, InvalidOperation

from dex import (
    AsyncContext,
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

PAGE_SIZE = 50  # bids per page == bids per stored chunk
RETAINED_BIDS = 2000
INACTIVITY_LIMIT = timedelta(days=30)
MAX_BATCH = 100

OPEN = "open"
ENDED = "ended"
UNSOLD = "unsold"


@dataclass(frozen=True)
class AuctionLot:
    """Flow start input. `ending`/`note` are internal loop state."""

    lot_id: str
    ending: str = ""
    note: str = ""


@dataclass(frozen=True)
class BidRequest:
    bidder: str | None
    amount_usd: str | None  # decimal dollars, e.g. "12.50"


@dataclass(frozen=True)
class BidReceipt:
    accepted: bool
    reason: str = ""


@dataclass(frozen=True)
class QueuedBid:
    bidder: str
    amount_cents: int


@dataclass(frozen=True)
class Bid:
    sequence: int  # 0-based acceptance order
    bidder: str
    amount_cents: int


@dataclass(frozen=True)
class BidChunk:
    bids: list[Bid] = field(default_factory=list)


@dataclass(frozen=True)
class EndRequest:
    note: str = ""


@dataclass(frozen=True)
class EndReceipt:
    accepted: bool
    reason: str = ""


@dataclass(frozen=True)
class AuctionStatus:
    state: str = OPEN  # open | ended | unsold
    closing_note: str = ""  # seller's note when state == ended


@dataclass(frozen=True)
class BidsPageRequest:
    before_sequence: int | None = None  # exclusive cursor; None = newest


@dataclass(frozen=True)
class BidsPage:
    bids: list[Bid]  # newest first
    next_cursor: int | None  # pass back as before_sequence; None = no older bids
    total_accepted: int


@dataclass(frozen=True)
class AuctionOutcome:
    state: str
    closing_note: str
    total_accepted: int


STATUS = Attribute("auction-status", AuctionStatus)  # written only by AcceptBids
NEXT_SEQUENCE = Attribute("next-sequence", int)  # written only by AcceptBids
BID_CHUNKS = AttributeMap("bid-chunks", BidChunk)  # written only by AcceptBids
BIDS = Channel("bids", QueuedBid)
CLOSE = Channel("close-requests", EndRequest)


def chunk_key(start: int) -> str:
    return f"{start:012d}"


def parse_amount_cents(raw: str | None) -> tuple[int | None, str]:
    if raw is None or not str(raw).strip():
        return None, "the bid has no amount"
    try:
        amount = Decimal(str(raw).strip())
    except InvalidOperation:
        return None, "the bid amount is not a number"
    if not amount.is_finite():
        return None, "the bid amount is not a number"
    if amount <= 0:
        return None, "the bid amount must be greater than zero"
    cents = amount * 100
    if cents != cents.to_integral_value():
        return None, "the bid amount cannot have fractions of a cent"
    return int(cents), ""


def _status(context: Context) -> AuctionStatus:
    return STATUS.get(context) or AuctionStatus()


# dex:group group-id:bids group-label:"Bids"
# dex:explanation text:"Record queued bids in order, keep the newest 2,000, and end the lot on a seller close or 30 quiet days."
class AcceptBids(Step[AuctionLot]):
    def __init__(self, inactivity_limit: timedelta, retained_bids: int) -> None:
        self.inactivity_limit = inactivity_limit
        self.retained_bids = retained_bids

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_load_attribute_maps=(BID_CHUNKS,),
            execute_load_channels=(BIDS,),
        )

    def wait_for(self, context: Context, input: AuctionLot) -> Wait:
        if input.ending:
            # Draining after the end: take what is queued now, do not wait.
            return Wait.until(BIDS.at_most(MAX_BATCH))
        # A new wait is a new Timer, so every batch of bids restarts the 30 days.
        return Wait.any_of(
            BIDS.for_range(at_least=1, at_most=MAX_BATCH),
            CLOSE.for_one(),
            Timer.by_duration(self.inactivity_limit),
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: AuctionLot
    ) -> StepDecision:
        queued = list(BIDS.results(context))
        closes = list(CLOSE.results(context))
        status = _status(context)
        next_sequence = NEXT_SEQUENCE.get(context) or 0

        if queued:
            self._append(context, queued, next_sequence)
            next_sequence += len(queued)
            NEXT_SEQUENCE.set(context, next_sequence)

        ending, note = input.ending, input.note
        if closes and ending != ENDED:
            ending, note = ENDED, closes[0].note
            STATUS.set(context, AuctionStatus(ENDED, note))
        elif context.has_timer_fired() and not ending:
            if BIDS.pending_messages(context):
                # A bid landed at the deadline: it counts and restarts the 30 days.
                return go_to(self, input)
            ending = UNSOLD
            STATUS.set(context, AuctionStatus(UNSOLD))
        elif ending == UNSOLD and queued:
            # A late bid reopened a lot we had tentatively marked unsold.
            STATUS.set(context, AuctionStatus(OPEN))
            return go_to(self, replace(input, ending="", note=""))
        elif queued and status.state != OPEN and ending == "":
            STATUS.set(context, AuctionStatus(OPEN))

        if not ending:
            return go_to(self, input)

        outcome = AuctionOutcome(ending, note, next_sequence)
        # Completes only if no bid is still queued; otherwise bids accepted
        # before the end are drained by one more pass.
        return force_complete_if_channels_empty(
            outcome,
            StepMovement.of(self, replace(input, ending=ending, note=note)),
            BIDS,
        )

    def _append(self, context: Context, queued: list[QueuedBid], first: int) -> None:
        chunks: dict[int, list[Bid]] = {}
        for offset, item in enumerate(queued):
            sequence = first + offset
            start = sequence // PAGE_SIZE * PAGE_SIZE
            if start not in chunks:
                existing = BID_CHUNKS.get(context, chunk_key(start))
                chunks[start] = list(existing.bids) if existing else []
            chunks[start].append(Bid(sequence, item.bidder, item.amount_cents))
        for start, bids in chunks.items():
            BID_CHUNKS.set(context, chunk_key(start), BidChunk(bids))
        # Drop whole chunks that lie entirely before the retained window.
        floor = first + len(queued) - self.retained_bids
        for key in BID_CHUNKS.get_all_instance_keys(context):
            if int(key) + PAGE_SIZE <= floor:
                BID_CHUNKS.delete(context, key)


class AuctionFlow(Flow[AuctionLot]):
    def __init__(
        self,
        inactivity_limit: timedelta = INACTIVITY_LIMIT,
        retained_bids: int = RETAINED_BIDS,
    ) -> None:
        self.retained_bids = retained_bids
        self.accept_bids = AcceptBids(inactivity_limit, retained_bids)

    def get_steps(self) -> StepList[AuctionLot]:
        return StepList.start_step(self.accept_bids)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATUS, NEXT_SEQUENCE, BID_CHUNKS, BIDS, CLOSE)

    # Lock-free on purpose: publishing never conflicts, so concurrent valid bids
    # are never refused. The Channel keeps them in acceptance order.
    @rpc(timeout=timedelta(seconds=10))
    def place_bid(self, context: Context, request: BidRequest) -> RPCResult[BidReceipt]:
        bidder = (request.bidder or "").strip()
        if not bidder:
            return RPCResult(BidReceipt(False, "the bid has no bidder"))
        cents, reason = parse_amount_cents(request.amount_usd)
        if cents is None:
            return RPCResult(BidReceipt(False, reason))
        if _status(context).state != OPEN:
            return RPCResult(BidReceipt(False, "the auction has ended"))
        BIDS.publish(context, QueuedBid(bidder, cents))
        return RPCResult(BidReceipt(True))

    @rpc(timeout=timedelta(seconds=10))
    def end_auction(self, context: Context, request: EndRequest) -> RPCResult[EndReceipt]:
        if _status(context).state == ENDED:
            return RPCResult(EndReceipt(False, "the auction has already ended"))
        CLOSE.publish(context, request)
        return RPCResult(EndReceipt(True))

    @rpc(timeout=timedelta(seconds=10), load_attribute_maps=(BID_CHUNKS,))
    def get_bids_page(
        self, context: Context, request: BidsPageRequest
    ) -> RPCResult[BidsPage]:
        total = NEXT_SEQUENCE.get(context) or 0
        floor = max(0, total - self.retained_bids)
        end = total if request.before_sequence is None else min(request.before_sequence, total)
        start = max(floor, end - PAGE_SIZE)
        found: dict[int, Bid] = {}
        chunk_start = max(start, 0) // PAGE_SIZE * PAGE_SIZE
        while chunk_start < end:
            chunk = BID_CHUNKS.get(context, chunk_key(chunk_start))
            for bid in chunk.bids if chunk else []:
                if start <= bid.sequence < end:
                    found[bid.sequence] = bid
            chunk_start += PAGE_SIZE
        bids = [found[s] for s in sorted(found, reverse=True)]
        return RPCResult(BidsPage(bids, start if start > floor else None, total))
