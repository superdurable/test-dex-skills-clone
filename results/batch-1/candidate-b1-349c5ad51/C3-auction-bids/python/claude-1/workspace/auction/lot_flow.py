"""One auction lot as one durable Dex Flow.

Lifecycle: the lot is open until the seller ends it or 30 days pass without a
bid. Bidders call ``place_bid``; the RPC validates and publishes the bid to a
Channel (that publish is the acceptance, and Channel order is acceptance
order). One waiting Step consumes the Channel in batches and appends to a
sequentially chunked AttributeMap that keeps only the most recent bids.
"""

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
    StepOptions,
    Timer,
    Wait,
    go_to,
    graceful_complete,
    rpc,
)

INACTIVITY_WINDOW = timedelta(days=30)
PAGE_SIZE = 50  # bids per page read by people
CHUNK_SIZE = PAGE_SIZE  # bids per AttributeMap chunk
MAX_ARCHIVED_CHUNKS = 40  # 40 * 50 = the most recent 2,000 bids are always kept
MAX_BIDS_PER_BATCH = 500  # bounds one commit when a backlog of bids is queued
CURRENT_CHUNK = "current"

OUTCOME_ENDED_BY_SELLER = "ENDED_BY_SELLER"
OUTCOME_UNSOLD = "UNSOLD"


@dataclass(frozen=True)
class BidSubmission:
    bidder: str
    amount_usd: float


@dataclass(frozen=True)
class Bid:
    sequence: int  # 1-based, in the order bids were accepted
    bidder: str
    amount_usd: float


@dataclass(frozen=True)
class BidChunk:
    bids: list[Bid]  # oldest first


@dataclass(frozen=True)
class LotOutcome:
    kind: str  # OUTCOME_ENDED_BY_SELLER or OUTCOME_UNSOLD
    closing_note: str = ""


@dataclass(frozen=True)
class BidReceipt:
    accepted: bool
    reason: str = ""


@dataclass(frozen=True)
class EndReceipt:
    ended: bool
    reason: str = ""


@dataclass(frozen=True)
class EndRequest:
    closing_note: str


def chunk_key(first_sequence: int) -> str:
    return f"{first_sequence:012d}"


# Dex state. An unset OUTCOME means the lot is open.
BIDS = Channel("bids", BidSubmission)
SELLER_ENDS = Channel("seller-ends", str)
OUTCOME = Attribute("lot-outcome", LotOutcome)
ACCEPTED_COUNT = Attribute("recorded-bid-count", int)
RETAINED_FROM = Attribute("oldest-retained-sequence", int)  # unset = 1
BID_CHUNKS = AttributeMap("bid-chunks", BidChunk)


# dex:group group-id:collect group-label:"Collect bids"
# dex:explanation text:"Wait for bids, the seller's end, or 30 quiet days, and record queued bids."
class CollectBids(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        # Bids are declared first so bids accepted before the end are recorded first.
        # Looping back to this Step restarts the 30-day Timer after every batch of bids.
        return Wait.any_of(
            BIDS.for_range(at_least=1, at_most=MAX_BIDS_PER_BATCH),
            SELLER_ENDS.for_one(),
            Timer.by_duration(INACTIVITY_WINDOW),
        )

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_load_attribute_map_instances=(BID_CHUNKS.load(CURRENT_CHUNK),),
        )

    def execute(self, context: Context, input: None) -> StepDecision:
        submissions = BIDS.results(context)
        if submissions:
            self.record_bids(context, submissions)
            return go_to(CollectBids, None)
        ends = SELLER_ENDS.results(context)
        if ends:
            return go_to(CloseLot, LotOutcome(OUTCOME_ENDED_BY_SELLER, ends[0]))
        return go_to(CloseLot, LotOutcome(OUTCOME_UNSOLD))

    def record_bids(self, context: Context, submissions: list[BidSubmission]) -> None:
        sequence = ACCEPTED_COUNT.get(context) or 0
        retained_from = RETAINED_FROM.get(context) or 1
        current = BID_CHUNKS.get(context, CURRENT_CHUNK)  # an unset instance reads as None
        bids = list(current.bids) if current is not None else []
        for submission in submissions:
            sequence += 1
            bids.append(Bid(sequence, submission.bidder, submission.amount_usd))
            if len(bids) < CHUNK_SIZE:
                continue
            # Archive the full chunk (immutable), then drop chunks beyond the retention bound.
            BID_CHUNKS.set(context, chunk_key(sequence - CHUNK_SIZE + 1), BidChunk(bids))
            bids = []
            archived = sequence // CHUNK_SIZE - (retained_from - 1) // CHUNK_SIZE
            while archived > MAX_ARCHIVED_CHUNKS:
                BID_CHUNKS.delete(context, chunk_key(retained_from))
                retained_from += CHUNK_SIZE
                archived -= 1
        BID_CHUNKS.set(context, CURRENT_CHUNK, BidChunk(bids))
        ACCEPTED_COUNT.set(context, sequence)
        RETAINED_FROM.set(context, retained_from)



# dex:group group-id:close group-label:"Close the lot"
# dex:explanation text:"Record how the lot ended and finish the Flow."
class CloseLot(Step[LotOutcome]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_lock_attributes=(OUTCOME.lock(),),
            execute_load_channels=(BIDS,),
        )

    def execute(self, context: Context, input: LotOutcome) -> StepDecision:
        if BIDS.pending_messages(context):
            # An accepted bid is never dropped: a bid queued at the edge of the 30 days (or
            # before the seller's end) is recorded first; the 30-day window restarts.
            return go_to(CollectBids, None)
        existing = OUTCOME.get(context)
        if existing is not None:
            # The seller's end already recorded the outcome and refuses new bids.
            return graceful_complete(existing.kind)
        OUTCOME.set(context, input)
        return graceful_complete(input.kind)


class AuctionLotFlow(Flow[None]):
    def __init__(self) -> None:
        self.collect_bids = CollectBids()
        self.close_lot = CloseLot()

    def get_steps(self) -> StepList[None]:
        return StepList.start_step(self.collect_bids).other_steps(self.close_lot)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            BIDS, SELLER_ENDS, OUTCOME, ACCEPTED_COUNT, RETAINED_FROM, BID_CHUNKS
        )

    @rpc
    def place_bid(self, context: Context, submission: BidSubmission) -> RPCResult[BidReceipt]:
        if not isinstance(submission.bidder, str) or not submission.bidder.strip():
            return RPCResult(BidReceipt(False, "A bid needs a bidder."))
        amount = submission.amount_usd
        if isinstance(amount, bool) or not isinstance(amount, (int, float)) or not amount > 0 or amount == float("inf"):
            return RPCResult(BidReceipt(False, "The bid amount must be a positive number of US dollars."))
        if OUTCOME.get(context) is not None:
            return RPCResult(BidReceipt(False, "This lot has ended and no longer takes bids."))
        BIDS.publish(context, BidSubmission(submission.bidder.strip(), float(amount)))
        return RPCResult(BidReceipt(True))

    @rpc(lock_attributes=(OUTCOME.lock(),))
    def end_auction(self, context: Context, request: EndRequest) -> RPCResult[EndReceipt]:
        if OUTCOME.get(context) is not None:
            return RPCResult(EndReceipt(False, "This lot has already ended."))
        # Recording the outcome here refuses every later bid; bids accepted before this
        # commit are already queued and are recorded before CollectBids sees the end.
        OUTCOME.set(context, LotOutcome(OUTCOME_ENDED_BY_SELLER, request.closing_note))
        SELLER_ENDS.publish(context, request.closing_note)
        return RPCResult(EndReceipt(True))
