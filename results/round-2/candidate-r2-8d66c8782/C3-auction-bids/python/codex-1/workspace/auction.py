"""Durable single-lot auction. Amounts are integer US cents."""
from dataclasses import dataclass, field
from datetime import timedelta
from dex import (Attribute, AttributeMap, Channel, Context, Flow, PersistenceSchema,
                 RPCResult, Step, StepDecision, StepList, StepMovement, StepOptions,
                 Timer, Wait, force_complete_if_channels_empty, go_to, rpc)

WINDOW = timedelta(days=30)
PAGE_SIZE = 50
RETAIN = 2000

@dataclass(frozen=True)
class Bid:
    bidder: str
    amount_cents: int

@dataclass(frozen=True)
class Command:
    kind: str
    bidder: str = ''
    amount_cents: int = 0
    note: str = ''

@dataclass(frozen=True)
class AuctionState:
    count: int = 0
    close_kind: str = ''
    closing_note: str = ''

@dataclass(frozen=True)
class BidPage:
    bids: list[Bid] = field(default_factory=list)
    next_before: int = 0

STATE = Attribute('auction-state', AuctionState)
CHUNKS = AttributeMap('bid-chunks', list[Bid])
COMMANDS = Channel('commands', Command)

# dex:group group-id:auction group-label:"Auction"
# dex:explanation text:"Wait for bids, a seller close request, or inactivity."
class AwaitAuction(Step[None]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_load_attribute_maps=(CHUNKS,))

    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.any_of(COMMANDS.for_range(at_least=1, at_most=50), Timer.by_duration(WINDOW))

    def execute(self, context: Context, input: None) -> StepDecision:
        state = STATE.get(context) or AuctionState()
        if context.has_timer_fired():
            return go_to(FinalizeAuction, 'inactive')
        count, close_kind, note = state.count, state.close_kind, state.closing_note
        changed: dict[str, list[Bid]] = {}
        for command in COMMANDS.results(context):
            if command.kind == 'bid':
                key = str(count // PAGE_SIZE)
                if key not in changed:
                    try:
                        changed[key] = list(CHUNKS.get(context, key) or [])
                    except KeyError:
                        changed[key] = []
                changed[key].append(Bid(command.bidder, command.amount_cents))
                count += 1
                # Retain at most 2,000 visible bids; delete an expired chunk as soon
                # as no retained sequence belongs to it.
                expired = count - RETAIN
                if expired > 0 and expired % PAGE_SIZE == 0:
                    CHUNKS.delete(context, str(expired // PAGE_SIZE - 1))
            elif command.kind == 'close' and not close_kind:
                close_kind, note = 'seller', command.note
        for key, chunk in changed.items():
            CHUNKS.set(context, key, chunk)
        STATE.set(context, AuctionState(count, close_kind, note))
        if close_kind:
            return go_to(FinalizeAuction, close_kind)
        return go_to(AwaitAuction, None)

# dex:group group-id:auction group-label:"Auction"
# dex:explanation text:"Close atomically only after all accepted commands are drained."
class FinalizeAuction(Step[str]):
    def execute(self, context: Context, input: str) -> StepDecision:
        state = STATE.get(context) or AuctionState()
        # A pending command wins over closure. For inactivity, process it and
        # restart the timer; for seller closure the close intent stays in state.
        outcome = AuctionState(state.count, input, state.closing_note)
        return force_complete_if_channels_empty(outcome, StepMovement.of(AwaitAuction, None), COMMANDS)

class AuctionFlow(Flow[None]):
    def __init__(self) -> None:
        self.await_auction = AwaitAuction()
        self.finalize_auction = FinalizeAuction()

    def get_steps(self) -> StepList[None]:
        return StepList.start_step(self.await_auction).other_steps(self.finalize_auction)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATE, CHUNKS, COMMANDS)

    @rpc
    def place_bid(self, context: Context, bid: Bid) -> RPCResult[str]:
        if not isinstance(bid.bidder, str) or not bid.bidder.strip():
            return RPCResult('bidder is required')
        if type(bid.amount_cents) is not int or bid.amount_cents <= 0:
            return RPCResult('amount must be a positive number of US cents')
        COMMANDS.publish(context, Command('bid', bid.bidder, bid.amount_cents))
        return RPCResult('accepted')

    @rpc
    def end_auction(self, context: Context, note: str) -> None:
        COMMANDS.publish(context, Command('close', note=note))

    @rpc(load_attribute_maps=(CHUNKS,))
    def get_bid_page(self, context: Context, before: int) -> RPCResult[BidPage]:
        state = STATE.get(context) or AuctionState()
        end = state.count if before == 0 else before
        oldest = max(0, state.count - RETAIN)
        if end > state.count or end <= oldest and before != 0:
            raise ValueError('page cursor is expired or invalid')
        start = max(oldest, end - PAGE_SIZE)
        bids: list[Bid] = []
        for sequence in range(end - 1, start - 1, -1):
            chunk = CHUNKS.get(context, str(sequence // PAGE_SIZE))
            bids.append(chunk[sequence % PAGE_SIZE])
        return RPCResult(BidPage(bids, start if start > oldest else 0))
