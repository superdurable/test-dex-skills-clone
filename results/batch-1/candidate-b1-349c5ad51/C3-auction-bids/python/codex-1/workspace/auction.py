from dataclasses import dataclass
from datetime import timedelta

from dex import (Attribute, AttributeMap, Channel, Context, Flow, PersistenceSchema,
                 RPCResult, Step, StepDecision, StepList, StepMovement, StepOptions,
                 Timer, Wait, force_complete_if_channels_empty, go_to, rpc)

PAGE_SIZE = 50
MAX_PAGES = 40

@dataclass(frozen=True)
class Bid:
    bidder: str
    amount_cents: int

@dataclass(frozen=True)
class BidRecord:
    sequence: int
    bidder: str
    amount_cents: int

@dataclass(frozen=True)
class BidChunk:
    bids: list[BidRecord]

@dataclass(frozen=True)
class AuctionState:
    next_sequence: int = 1
    outcome: str = 'open'
    closing_note: str = ''

@dataclass(frozen=True)
class BidResult:
    accepted: bool
    reason: str = ''

BIDS = Channel('bids', Bid)
CLOSE = Channel('close', str)
STATE = Attribute('auction_state', AuctionState)
CHUNKS = AttributeMap('bid_chunks', BidChunk)

# dex:group group-id:auction group-label:"Auction"
# dex:explanation text:"Wait for accepted bids, seller closure, or inactivity."
class AwaitAuction(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.any_of(BIDS.for_one(), CLOSE.for_one(), Timer.by_duration(timedelta(days=30)))

    def execute(self, context: Context, input: None) -> StepDecision:
        bids = BIDS.results(context)
        if bids:
            return go_to(RecordBid, bids[0])
        notes = CLOSE.results(context)
        if notes:
            state = STATE.get(context) or AuctionState()
            STATE.set(context, AuctionState(state.next_sequence, 'seller_closed', notes[0]))
            return go_to(DrainBids, None)
        return go_to(ExpireAuction, None)

# dex:group group-id:auction group-label:"Auction"
# dex:explanation text:"Record one accepted bid in a bounded page."
class RecordBid(Step[Bid]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_load_attribute_map_instances=(CHUNKS.load('current'),))

    def execute(self, context: Context, input: Bid) -> StepDecision:
        state = STATE.get(context) or AuctionState()
        current = CHUNKS.get(context, 'current') or BidChunk([])
        if not current.bids and state.next_sequence > PAGE_SIZE * MAX_PAGES:
            CHUNKS.delete(context, str((state.next_sequence - 1) // PAGE_SIZE - MAX_PAGES))
        entries = [*current.bids, BidRecord(state.next_sequence, input.bidder, input.amount_cents)]
        if len(entries) == PAGE_SIZE:
            page = (state.next_sequence - 1) // PAGE_SIZE
            CHUNKS.set(context, str(page), BidChunk(entries))
            if page >= MAX_PAGES:
                CHUNKS.delete(context, str(page - MAX_PAGES))
            entries = []
        CHUNKS.set(context, 'current', BidChunk(entries))
        STATE.set(context, AuctionState(state.next_sequence + 1, state.outcome, state.closing_note))
        if state.outcome == 'seller_closed':
            return go_to(DrainBids, None)
        return go_to(AwaitAuction, None)

# dex:group group-id:auction group-label:"Auction"
# dex:explanation text:"Drain accepted bids before completing seller closure."
class DrainBids(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.skip_immediately()

    def execute(self, context: Context, input: None) -> StepDecision:
        return force_complete_if_channels_empty('seller_closed', StepMovement.of(DrainOne, None), BIDS)

# dex:group group-id:auction group-label:"Auction"
# dex:explanation text:"Read the next accepted bid during closure."
class DrainOne(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(BIDS.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        return go_to(RecordBid, BIDS.results(context)[0])

# dex:group group-id:auction group-label:"Auction"
# dex:explanation text:"End an inactive auction only if no accepted bid is queued."
class ExpireAuction(Step[None]):
    def execute(self, context: Context, input: None) -> StepDecision:
        state = STATE.get(context) or AuctionState()
        STATE.set(context, AuctionState(state.next_sequence, 'unsold', ''))
        return force_complete_if_channels_empty('unsold', StepMovement.of(ResumeAuction, None), BIDS)

# dex:group group-id:auction group-label:"Auction"
# dex:explanation text:"Resume when a bid races the inactivity deadline."
class ResumeAuction(Step[None]):
    def execute(self, context: Context, input: None) -> StepDecision:
        state = STATE.get(context) or AuctionState()
        STATE.set(context, AuctionState(state.next_sequence, 'open', ''))
        return go_to(AwaitAuction, None)

class AuctionFlow(Flow[None]):
    def __init__(self) -> None:
        self.await_auction = AwaitAuction()
        self.record_bid = RecordBid()
        self.drain_bids = DrainBids()
        self.drain_one = DrainOne()
        self.expire = ExpireAuction()
        self.resume = ResumeAuction()

    def get_steps(self) -> StepList[None]:
        return StepList.start_step(self.await_auction).other_steps(self.record_bid, self.drain_bids, self.drain_one, self.expire, self.resume)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(BIDS, CLOSE, STATE, CHUNKS)

    @rpc
    def place_bid(self, context: Context, input: Bid) -> RPCResult[BidResult]:
        if not isinstance(input.bidder, str) or not input.bidder.strip():
            return RPCResult(BidResult(False, 'bidder is required'))
        if type(input.amount_cents) is not int or input.amount_cents <= 0:
            return RPCResult(BidResult(False, 'amount must be positive whole US cents'))
        BIDS.publish(context, input)
        return RPCResult(BidResult(True))

    @rpc
    def end_auction(self, context: Context, note: str) -> RPCResult[bool]:
        CLOSE.publish(context, note)
        return RPCResult(True)
