"""AuctionLotFlow: one durable Flow per lot.

Design
- place_bid / end_auction are RPCs that only validate and publish to Channels.
  Publishing takes no lock, so simultaneous bidders never conflict.
- AwaitBids is the single consumer and the single writer of bid history. It waits
  on (bids | seller close | inactivity Timer) and loops to itself; every new
  execution registers a fresh 30-day Timer, so each bid restarts the 30 days.
- History is a sequentially chunked AttributeMap (50 bids per chunk, aligned to the
  absolute sequence number). Only the newest 2,000 bids are retained.
- Ending drains the bid Channel first (force_complete_if_channels_empty), so every
  bid accepted before the end is recorded.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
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

INACTIVITY_LIMIT = timedelta(days=30)
CHUNK_SIZE = 50
RETAINED_BIDS = 2000
MAX_BIDS_PER_BATCH = 500
CURRENT_CHUNK = "current"

STATUS_OPEN = "open"
STATUS_ENDED = "ended"
OUTCOME_CLOSED_BY_SELLER = "closed_by_seller"
OUTCOME_UNSOLD = "unsold_no_bids_for_30_days"


def chunk_key(first_seq: int) -> str:
    return f"{first_seq:020d}"


# ---- payloads -------------------------------------------------------------

@dataclass(frozen=True)
class LotStart:
    title: str


@dataclass(frozen=True)
class LotEnding:
    outcome: str
    note: str = ""


@dataclass(frozen=True)
class AwaitInput:
    ending: LotEnding | None = None  # set while draining bids before closing


@dataclass(frozen=True)
class BidRequest:
    bidder: str
    amount_usd: str  # decimal text, e.g. "125.50"


@dataclass(frozen=True)
class BidReceipt:
    accepted: bool
    reason: str = ""


@dataclass(frozen=True)
class BidMessage:
    bidder: str
    amount_usd: str
    accepted_at: str


@dataclass(frozen=True)
class EndAuctionRequest:
    closing_note: str


@dataclass
class Bid:
    seq: int
    bidder: str
    amount_usd: str
    accepted_at: str


@dataclass
class BidChunk:
    bids: list[Bid] = field(default_factory=list)


@dataclass
class LotState:
    status: str = STATUS_OPEN
    title: str = ""
    outcome: str = ""
    closing_note: str = ""


@dataclass(frozen=True)
class LotResult:
    outcome: str
    closing_note: str
    total_bids: int


LOT_STATE = Attribute("lot-state", LotState)
NEXT_SEQ = Attribute("next-bid-seq", int)  # also: total bids ever accepted
BID_CHUNKS = AttributeMap("bid-chunks", BidChunk)
BIDS = Channel("bids", BidMessage)
END_REQUESTS = Channel("end-requests", str)


def validate_bid(request: BidRequest) -> tuple[str, str]:
    """Return (normalized amount, "") or ("", reason)."""
    bidder = request.bidder
    if not isinstance(bidder, str) or not bidder.strip():
        return "", "a bid needs a bidder"
    raw = request.amount_usd
    if isinstance(raw, bool) or not isinstance(raw, (str, int)):
        return "", "the amount must be given as US dollars, e.g. \"125.50\""
    try:
        amount = Decimal(str(raw).strip())
    except InvalidOperation:
        return "", f"'{raw}' is not a valid US dollar amount"
    if not amount.is_finite():
        return "", f"'{raw}' is not a valid US dollar amount"
    if amount <= 0:
        return "", "the amount must be greater than $0"
    return format(amount, "f"), ""


# ---- steps ----------------------------------------------------------------

# dex:group group-id:open group-label:"Open"
# dex:explanation text:"Mark the lot open."
class OpenLot(Step[LotStart]):
    def execute(self, context: Context, input: LotStart) -> StepDecision:
        LOT_STATE.set(context, LotState(STATUS_OPEN, input.title))
        return go_to(AwaitBids, AwaitInput())


# dex:group group-id:bids group-label:"Bids"
# dex:explanation text:"Record bids, end on seller request or after 30 quiet days."
class AwaitBids(Step[AwaitInput]):
    def __init__(self, inactivity: timedelta) -> None:
        self.inactivity = inactivity

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_load_attribute_map_instances=(BID_CHUNKS.load(CURRENT_CHUNK),),
        )

    def wait_for(self, context: Context, input: AwaitInput) -> Wait:
        batch = BIDS.for_range(at_least=1, at_most=MAX_BIDS_PER_BATCH)
        if input.ending is not None:
            return Wait.until(batch)  # only draining; nothing else to wait for
        # Bids are declared first: when several are ready, bids win, so bids
        # accepted before a close request are always recorded first.
        return Wait.any_of(
            batch,
            END_REQUESTS.for_one(),
            Timer.by_duration(self.inactivity),  # fresh on every execution
        )

    def execute(self, context: Context, input: AwaitInput) -> StepDecision:
        bids = list(BIDS.results(context))
        next_seq = NEXT_SEQ.get(context)
        if bids:
            next_seq = self._record(context, bids, next_seq)

        ending = input.ending
        if ending is None:
            if bids:
                return go_to(AwaitBids, AwaitInput())  # new execution => new Timer
            if context.has_timer_fired():
                ending = LotEnding(OUTCOME_UNSOLD)
            else:
                note = list(END_REQUESTS.results(context))[0]
                ending = LotEnding(OUTCOME_CLOSED_BY_SELLER, note)
            state = LOT_STATE.get(context)
            LOT_STATE.set(
                context,
                LotState(STATUS_ENDED, state.title, ending.outcome, ending.note),
            )
        # Close only if no bid slipped into the Channel meanwhile; otherwise go
        # around once more to record it, then try again.
        return force_complete_if_channels_empty(
            LotResult(ending.outcome, ending.note, next_seq),
            StepMovement.of(AwaitBids, AwaitInput(ending)),
            BIDS,
        )

    @staticmethod
    def _record(context: Context, messages: list[BidMessage], next_seq: int) -> int:
        current = BID_CHUNKS.get(context, CURRENT_CHUNK) or BidChunk()
        for message in messages:
            current.bids.append(
                Bid(next_seq, message.bidder, message.amount_usd, message.accepted_at)
            )
            next_seq += 1
            if len(current.bids) == CHUNK_SIZE:
                first = current.bids[0].seq
                BID_CHUNKS.set(context, chunk_key(first), current)  # archive
                if first - RETAINED_BIDS >= 0:  # now entirely outside newest 2,000
                    BID_CHUNKS.delete(context, chunk_key(first - RETAINED_BIDS))
                current = BidChunk()
        BID_CHUNKS.set(context, CURRENT_CHUNK, current)
        NEXT_SEQ.set(context, next_seq)
        return next_seq


# ---- flow -----------------------------------------------------------------

class AuctionLotFlow(Flow[LotStart]):
    def __init__(self, inactivity: timedelta = INACTIVITY_LIMIT) -> None:
        self.open_lot = OpenLot()
        self.await_bids = AwaitBids(inactivity)

    def get_steps(self) -> StepList[LotStart]:
        return StepList.start_step(self.open_lot).other_steps(self.await_bids)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(LOT_STATE, NEXT_SEQ, BID_CHUNKS, BIDS, END_REQUESTS)

    @rpc(timeout=timedelta(seconds=10))
    def place_bid(self, context: Context, request: BidRequest) -> RPCResult[BidReceipt]:
        amount, reason = validate_bid(request)
        if reason:
            return RPCResult(BidReceipt(False, reason))
        if LOT_STATE.get(context).status == STATUS_ENDED:
            return RPCResult(BidReceipt(False, "the auction has ended"))
        BIDS.publish(
            context,
            BidMessage(
                request.bidder.strip(), amount, datetime.now(timezone.utc).isoformat()
            ),
        )
        return RPCResult(BidReceipt(True))

    @rpc(timeout=timedelta(seconds=10))
    def end_auction(
        self, context: Context, request: EndAuctionRequest
    ) -> RPCResult[BidReceipt]:
        if not isinstance(request.closing_note, str) or not request.closing_note.strip():
            return RPCResult(BidReceipt(False, "a closing note is required"))
        if LOT_STATE.get(context).status == STATUS_ENDED:
            return RPCResult(BidReceipt(False, "the auction has already ended"))
        END_REQUESTS.publish(context, request.closing_note.strip())
        return RPCResult(BidReceipt(True))
