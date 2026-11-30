from __future__ import annotations

from dataclasses import dataclass, field
from datetime import timedelta
from dex import (Attribute, AttributeMap, Channel, Context, Flow, PersistenceSchema,
                 RPCResult, Step, StepDecision, StepList, StepMovement, StepOptions,
                 Timer, Wait, force_complete_if_channels_empty, go_to, rpc)

WINDOW = timedelta(days=30)
CHUNK_SIZE = 50
RETAIN = 2000
CURRENT = 'current'

@dataclass
class Bid:
    bidder: str
    amount_cents: int

@dataclass
class RecordedBid:
    sequence: int
    bidder: str
    amount_cents: int

@dataclass
class Chunk:
    bids: list[RecordedBid] = field(default_factory=list)

@dataclass
class State:
    count: int = 0
    status: str = 'open'
    closing_note: str = ''

@dataclass
class BidResult:
    accepted: bool
    reason: str = ''

BIDS = Channel('bids', Bid)
CLOSE = Channel('close', str)
STATE = Attribute('state', State)
CHUNKS = AttributeMap('chunks', Chunk)

# dex:group group-id:auction group-label:"Auction"
# dex:explanation text:"Record accepted bids and wait for activity or closure."
class AwaitAuction(Step[str]):
    def wait_for(self, context: Context, input: str) -> Wait:
        if input:
            return Wait.until(BIDS.for_one())
        return Wait.any_of(BIDS.for_one(), CLOSE.for_one(), Timer.by_duration(WINDOW))

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_load_attribute_map_instances=(CHUNKS.load(CURRENT),))

    def execute(self, context: Context, input: str) -> StepDecision:
        if context.has_timer_fired():
            return go_to(CloseInactive, None)
        bids = BIDS.results(context)
        if not bids:
            return go_to(CloseAuction, CLOSE.results(context)[0])
        state = STATE.get(context) or State()
        chunk = CHUNKS.get(context, CURRENT) or Chunk()
        bid = bids[0]
        state.count += 1
        chunk.bids.append(RecordedBid(state.count, bid.bidder, bid.amount_cents))
        if len(chunk.bids) == CHUNK_SIZE:
            first = chunk.bids[0].sequence
            CHUNKS.set(context, str(first), chunk)
            expired = first - RETAIN
            if expired > 0:
                CHUNKS.delete(context, str(expired))
            chunk = Chunk()
        CHUNKS.set(context, CURRENT, chunk)
        STATE.set(context, state)
        if input:
            return go_to(CloseAuction, input)
        return go_to(AwaitAuction, '')

# dex:group group-id:auction group-label:"Auction"
# dex:explanation text:"Close after processing bids already queued."
class CloseAuction(Step[str]):
    def execute(self, context: Context, input: str) -> StepDecision:
        state = STATE.get(context) or State()
        state.status = 'seller_closed'
        state.closing_note = input
        STATE.set(context, state)
        return force_complete_if_channels_empty(state, StepMovement.of(AwaitAuction, input), BIDS)

# dex:group group-id:auction group-label:"Auction"
# dex:explanation text:"Close an inactive lot if no activity is queued."
class CloseInactive(Step[None]):
    def execute(self, context: Context, input: None) -> StepDecision:
        state = STATE.get(context) or State()
        state.status = 'unsold_inactive'
        STATE.set(context, state)
        return force_complete_if_channels_empty(state, StepMovement.of(AwaitAuction, ''), BIDS, CLOSE)

class AuctionFlow(Flow[str]):
    def __init__(self) -> None:
        self.await_auction = AwaitAuction()
        self.close_auction = CloseAuction()
        self.close_inactive = CloseInactive()

    def get_steps(self) -> StepList[str]:
        return StepList.start_step(self.await_auction).other_steps(self.close_auction, self.close_inactive)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATE, CHUNKS, BIDS, CLOSE)

    @rpc
    def place_bid(self, context: Context, bid: Bid) -> RPCResult[BidResult]:
        if not isinstance(bid.bidder, str) or not bid.bidder.strip():
            return RPCResult(BidResult(False, 'bidder is required'))
        if type(bid.amount_cents) is not int or bid.amount_cents <= 0:
            return RPCResult(BidResult(False, 'amount must be positive whole cents'))
        BIDS.publish(context, bid)
        return RPCResult(BidResult(True))

    @rpc
    def end_auction(self, context: Context, note: str) -> RPCResult[bool]:
        if not note.strip():
            return RPCResult(False)
        CLOSE.publish(context, note)
        return RPCResult(True)
