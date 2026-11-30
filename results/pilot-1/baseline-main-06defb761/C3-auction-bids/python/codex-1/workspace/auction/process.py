from dataclasses import dataclass, field
from datetime import timedelta

from dex import (Attribute, Context, Flow, PersistenceSchema, RPCResult, Step,
                 StepDecision, StepList, StepMovement, StepOptions, Timer, Wait,
                 graceful_complete, rpc)

INACTIVITY = timedelta(days=30)

@dataclass(frozen=True)
class Bid:
    bidder: str
    amount_cents: int
    sequence: int = 0

@dataclass(frozen=True)
class AuctionState:
    status: str = 'open'
    closing_note: str = ''
    ending: str = ''
    total_bids: int = 0
    bids: list[Bid] = field(default_factory=list)

@dataclass(frozen=True)
class BidResult:
    accepted: bool
    reason: str = ''
    sequence: int = 0

STATE = Attribute('auction-state', AuctionState)

# dex:group group-id:auction group-label:"Auction"
# dex:explanation text:"End the auction after thirty days without a bid."
class Inactivity(Step[None]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE.lock(),))

    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(Timer.by_duration(INACTIVITY))

    def execute(self, context: Context, input: None) -> StepDecision:
        state = STATE.get(context)
        if state is not None and state.status == 'open':
            STATE.set(context, AuctionState('ended', '', 'inactivity_unsold', state.total_bids, state.bids))
        return graceful_complete(None)

# dex:group group-id:auction group-label:"Auction"
# dex:explanation text:"Complete an auction closed by its seller."
class Finish(Step[None]):
    def execute(self, context: Context, input: None) -> StepDecision:
        return graceful_complete(None)

class Auction(Flow[None]):
    def __init__(self) -> None:
        self.inactivity = Inactivity()
        self.finish = Finish()

    def get_steps(self) -> StepList[None]:
        return StepList.start_step(self.inactivity).other_steps(self.finish)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATE)

    @rpc(lock_attributes=(STATE.lock(),))
    def place_bid(self, context: Context, input: Bid) -> RPCResult[BidResult]:
        if not isinstance(input.bidder, str) or not input.bidder.strip():
            return RPCResult(BidResult(False, 'Bidder is required'))
        if type(input.amount_cents) is not int or input.amount_cents <= 0:
            return RPCResult(BidResult(False, 'Amount must be positive whole cents'))
        state = STATE.get(context)
        if state is None or state.status != 'open':
            return RPCResult(BidResult(False, 'Auction has ended'))
        sequence = state.total_bids + 1
        bid = Bid(input.bidder, input.amount_cents, sequence)
        STATE.set(context, AuctionState('open', '', '', sequence, (state.bids + [bid])[-2000:]))
        return RPCResult(BidResult(True, '', sequence),
                         next_steps=(StepMovement.of(self.inactivity, None),),
                         canceling_steps=(self.inactivity,))

    @rpc(lock_attributes=(STATE.lock(),))
    def close_auction(self, context: Context, input: str) -> RPCResult[bool]:
        state = STATE.get(context)
        if state is None or state.status != 'open':
            return RPCResult(False)
        STATE.set(context, AuctionState('ended', input, 'seller_closed', state.total_bids, state.bids))
        return RPCResult(True, next_steps=(StepMovement.of(self.finish, None),),
                         canceling_steps=(self.inactivity,))
