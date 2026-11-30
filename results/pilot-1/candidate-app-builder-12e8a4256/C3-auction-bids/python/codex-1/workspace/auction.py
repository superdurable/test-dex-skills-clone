from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import math

from dex import (Attribute, Channel, Context, Flow, PersistenceSchema, RPCResult,
                 Step, StepDecision, StepList, StepOptions, Timer, Wait, go_to,
                 graceful_complete, rpc)

WINDOW = 30 * 24 * 60 * 60
LIMIT = 2000

@dataclass(frozen=True)
class Bid:
    sequence: int
    bidder: str
    amount_cents: int

@dataclass(frozen=True)
class BidInput:
    bidder: str
    amount_cents: int

@dataclass(frozen=True)
class BidResult:
    accepted: bool
    reason: str
    sequence: int

@dataclass(frozen=True)
class CloseInput:
    note: str

@dataclass(frozen=True)
class CloseResult:
    closed: bool
    reason: str

@dataclass(frozen=True)
class PageInput:
    before_sequence: int = 0

@dataclass(frozen=True)
class AuctionView:
    status: str
    ending: str
    closing_note: str
    bids: list[Bid]
    next_before_sequence: int

STATUS = Attribute('status', str)
ENDING = Attribute('ending', str)
NOTE = Attribute('closing-note', str)
DEADLINE = Attribute('deadline', float)
SEQUENCE = Attribute('sequence', int)
BIDS = Attribute('bids', list[Bid])
ACTIVITY = Channel('activity', bool)

def now() -> float:
    return datetime.now(timezone.utc).timestamp()

# dex:group group-id:open group-label:"Open"
# dex:explanation text:"Wait for a bid or the inactivity deadline."
class AwaitActivity(Step[int]):
    def wait_for(self, context: Context, input: int) -> Wait:
        return Wait.any_of(ACTIVITY.at_least(1), Timer.by_duration(timedelta(seconds=input)))

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATUS.lock(),))

    def execute(self, context: Context, input: int) -> StepDecision:
        if STATUS.get(context) != 'open':
            return graceful_complete(None)
        remaining = DEADLINE.get(context) - now()
        if remaining <= 0:
            STATUS.set(context, 'ended')
            ENDING.set(context, 'unsold_inactivity')
            return graceful_complete(None)
        return go_to(AwaitActivity, max(1, math.ceil(remaining)))

# dex:group group-id:close group-label:"Close"
# dex:explanation text:"Finish a seller-closed auction."
class FinishAuction(Step[None]):
    def execute(self, context: Context, input: None) -> StepDecision:
        return graceful_complete(None)

class Auction(Flow[int]):
    def __init__(self) -> None:
        self.wait = AwaitActivity()
        self.finish = FinishAuction()

    def get_steps(self) -> StepList[int]:
        return StepList.start_step(self.wait).other_steps(self.finish)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATUS, ENDING, NOTE, DEADLINE, SEQUENCE, BIDS, ACTIVITY)

    @rpc(lock_attributes=(STATUS.lock(),))
    def place_bid(self, context: Context, input: BidInput) -> RPCResult[BidResult]:
        if not isinstance(input.bidder, str) or not input.bidder.strip():
            return RPCResult(BidResult(False, 'A bidder is required.', 0))
        if type(input.amount_cents) is not int or input.amount_cents <= 0:
            return RPCResult(BidResult(False, 'The amount must be positive US cents.', 0))
        if STATUS.get(context) != 'open' or now() >= DEADLINE.get(context):
            return RPCResult(BidResult(False, 'The auction has ended.', 0))
        sequence = SEQUENCE.get(context) + 1
        bids = BIDS.get(context) or []
        BIDS.set(context, (bids + [Bid(sequence, input.bidder.strip(), input.amount_cents)])[-LIMIT:])
        SEQUENCE.set(context, sequence)
        DEADLINE.set(context, now() + WINDOW)
        ACTIVITY.publish(context, True)
        return RPCResult(BidResult(True, '', sequence))

    @rpc(lock_attributes=(STATUS.lock(),))
    def close_auction(self, context: Context, input: CloseInput) -> RPCResult[CloseResult]:
        if STATUS.get(context) != 'open' or now() >= DEADLINE.get(context):
            return RPCResult(CloseResult(False, 'The auction has ended.'))
        STATUS.set(context, 'ended')
        ENDING.set(context, 'seller_closed')
        NOTE.set(context, input.note)
        from dex import StepMovement
        return RPCResult(CloseResult(True, ''), next_steps=(StepMovement.of(FinishAuction, None),), canceling_steps=(AwaitActivity,))

    @rpc
    def get_auction(self, context: Context, input: PageInput) -> RPCResult[AuctionView]:
        bids = BIDS.get(context) or []
        matching = [b for b in reversed(bids) if input.before_sequence <= 0 or b.sequence < input.before_sequence]
        page = matching[:50]
        cursor = page[-1].sequence if len(matching) > 50 else 0
        return RPCResult(AuctionView(STATUS.get(context) or 'open', ENDING.get(context) or '', NOTE.get(context) or '', page, cursor))

    @rpc
    def get_dex_summary(self, context: Context) -> RPCResult[dict[str, str]]:
        return RPCResult({})

    @rpc
    def get_dex_display(self, context: Context) -> RPCResult[dict[str, str]]:
        return RPCResult({})
