"""One Dex Flow per lot (Flow ID = lot ID).

Write path: bid / close RPCs only validate and *publish* to one Channel (no locks,
so concurrent bidders are never refused). A single consumer Step (CollectBids) is the
only writer of lot state and bid chunks, so order of acceptance == Channel order.
"""
import math
from dataclasses import dataclass, field, replace
from datetime import datetime, timedelta, timezone

from dex import (
    Attribute, AttributeMap, Channel, Context, Flow, PersistenceSchema, RPCResult,
    Step, StepDecision, StepList, StepOptions, Timer, Wait, go_to, rpc,
)

CHUNK_SIZE = 50            # bids per page / per stored chunk
KEEP_CHUNKS = 41           # newest 41 chunks => always >= 2,000 newest bids (<= 2,050 kept)
DEFAULT_IDLE_SECONDS = 30 * 24 * 3600

OPEN, ENDED = "open", "ended"
SELLER_CLOSED, UNSOLD = "closed_by_seller", "unsold_no_bids_for_30_days"


@dataclass(frozen=True)
class LotInput:
    title: str
    idle_seconds: int = DEFAULT_IDLE_SECONDS   # 30 days; shortened only by tests


@dataclass(frozen=True)
class LotState:
    state: str = OPEN                 # "open" | "ended"
    end_reason: str = ""              # SELLER_CLOSED | UNSOLD when ended
    closing_note: str = ""
    ended_at: str = ""
    total_bids: int = 0               # accepted bids ever (sequence of the newest bid)
    first_retained_seq: int = 1       # oldest bid sequence still stored
    last_bid_at: str = ""
    late_after_end: int = 0           # bids queued in the instant of ending, not counted


@dataclass(frozen=True)
class Bid:
    seq: int
    bidder: str
    amount_usd: float
    accepted_at: str


@dataclass(frozen=True)
class BidChunk:
    bids: list[Bid] = field(default_factory=list)


@dataclass(frozen=True)
class Event:               # message on the single ordered Channel
    kind: str              # "bid" | "close"
    at: str
    bidder: str = ""
    amount_usd: float = 0.0
    note: str = ""


@dataclass(frozen=True)
class BidRequest:
    bidder: str
    amount_usd: float


@dataclass(frozen=True)
class BidReceipt:
    accepted: bool
    reason: str = ""


@dataclass(frozen=True)
class CloseRequest:
    note: str = ""


LOT = Attribute("lot-state", LotState)
CHUNKS = AttributeMap("bid-chunks", BidChunk)
EVENTS = Channel("lot-events", Event)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


class CollectBids(Step[LotInput]):
    """Waits for events or the inactivity Timer; each loop restarts the Timer."""

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_load_attribute_maps=(CHUNKS,),
        )

    def wait_for(self, context: Context, input: LotInput) -> Wait:
        return Wait.any_of(
            EVENTS.at_least(1),    # takes every pending event, in order
            Timer.by_duration(timedelta(seconds=input.idle_seconds)),
        )

    def execute(self, context: Context, input: LotInput) -> StepDecision:
        lot = LOT.get(context)
        if context.has_timer_fired():
            if EVENTS.size(context) > 0:      # a bid arrived as the Timer fired: it counts
                return go_to(self, input)
            LOT.set(context, replace(lot, state=ENDED, end_reason=UNSOLD, ended_at=_now()))
            return go_to(SEALED, input)

        old_latest = (lot.total_bids - 1) // CHUNK_SIZE if lot.total_bids else -1
        chunks: dict[int, BidChunk] = {}

        def chunk(idx: int) -> BidChunk:
            if idx not in chunks:
                existing = CHUNKS.get(context, str(idx))
                chunks[idx] = existing if existing is not None else BidChunk()
            return chunks[idx]

        for ev in EVENTS.results(context):
            if lot.state == ENDED:
                lot = replace(lot, late_after_end=lot.late_after_end + 1)
            elif ev.kind == "close":
                lot = replace(lot, state=ENDED, end_reason=SELLER_CLOSED,
                              closing_note=ev.note, ended_at=ev.at)
            else:
                seq = lot.total_bids + 1
                c = chunk((seq - 1) // CHUNK_SIZE)
                c.bids.append(Bid(seq, ev.bidder, ev.amount_usd, ev.at))
                lot = replace(lot, total_bids=seq, last_bid_at=ev.at)

        for idx, c in chunks.items():
            CHUNKS.set(context, str(idx), c)
        if lot.total_bids:
            new_cutoff = (lot.total_bids - 1) // CHUNK_SIZE - KEEP_CHUNKS   # chunks <= cutoff dropped
            for idx in range(max(0, old_latest - KEEP_CHUNKS + 1), new_cutoff + 1):
                CHUNKS.delete(context, str(idx))
            if new_cutoff >= 0:
                lot = replace(lot, first_retained_seq=(new_cutoff + 1) * CHUNK_SIZE + 1)
        LOT.set(context, lot)
        return go_to(SEALED if lot.state == ENDED else self, input)


class SealedLot(Step[LotInput]):
    """Lot is over. Stays alive (state stays readable for years); drains stragglers."""

    def wait_for(self, context: Context, input: LotInput) -> Wait:
        return Wait.until(EVENTS.at_least(1))

    def execute(self, context: Context, input: LotInput) -> StepDecision:
        lot = LOT.get(context)
        LOT.set(context, replace(lot, late_after_end=lot.late_after_end + len(EVENTS.results(context))))
        return go_to(self, input)


SEALED = SealedLot()


class AuctionLotFlow(Flow[LotInput]):
    def __init__(self) -> None:
        self.collect_bids = CollectBids()

    def get_steps(self) -> StepList[LotInput]:
        return StepList.start_step(self.collect_bids).other_steps(SEALED)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(LOT, CHUNKS, EVENTS)

    @rpc(timeout=timedelta(seconds=10))
    def place_bid(self, context: Context, bid: BidRequest) -> RPCResult[BidReceipt]:
        """Validate, then publish. No lock: concurrent bidders never conflict."""
        bidder = bid.bidder.strip() if isinstance(bid.bidder, str) else ""
        if not bidder:
            return RPCResult(BidReceipt(False, "bid refused: a bidder is required"))
        amount = bid.amount_usd
        if isinstance(amount, bool) or not isinstance(amount, (int, float)) \
                or not math.isfinite(amount) or amount <= 0:
            return RPCResult(BidReceipt(False, "bid refused: amount must be a positive number of US dollars"))
        if LOT.get(context).state == ENDED:
            return RPCResult(BidReceipt(False, "bid refused: the auction has ended"))
        EVENTS.publish(context, Event("bid", _now(), bidder=bidder, amount_usd=float(amount)))
        return RPCResult(BidReceipt(True))

    @rpc(timeout=timedelta(seconds=10))
    def close_auction(self, context: Context, req: CloseRequest) -> RPCResult[BidReceipt]:
        if LOT.get(context).state == ENDED:
            return RPCResult(BidReceipt(False, "auction already ended"))
        EVENTS.publish(context, Event("close", _now(), note=req.note))
        return RPCResult(BidReceipt(True))
