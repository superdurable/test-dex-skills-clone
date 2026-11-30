from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
import math

from dex import (Attribute, Context, Flow, PersistenceSchema, RPCResult, Step,
                 StepDecision, StepList, StepMovement, StepOptions, Timer, Wait,
                 graceful_complete, rpc)

INACTIVITY = timedelta(days=30)
MAX_BIDS = 2000

@dataclass(frozen=True)
class Bid:
    bidder: str
    amount_cents: int
    sequence: int = 0

@dataclass(frozen=True)
class AuctionState:
    status: str = "open"
    ending: str = ""
    closing_note: str = ""
    last_activity: str = ""
    total_bids: int = 0
    bids: list[Bid] = field(default_factory=list)

@dataclass(frozen=True)
class Decision:
    accepted: bool
    reason: str
    sequence: int = 0

@dataclass(frozen=True)
class BidPage:
    bids: list[Bid]
    next_before: int = 0

STATE = Attribute("auction-state", AuctionState)

def now() -> datetime:
    return datetime.now(timezone.utc)

def activity(state: AuctionState, context: Context) -> datetime:
    return datetime.fromisoformat(state.last_activity) if state.last_activity else context.flow_started_at

def expired(state: AuctionState, context: Context) -> bool:
    return now() >= activity(state, context) + INACTIVITY

def end_unsold(state: AuctionState) -> AuctionState:
    return AuctionState("ended", "unsold_inactivity", "", state.last_activity, state.total_bids, state.bids)

# dex:group group-id:auction group-label:"Auction"
# dex:explanation text:"End the lot after its inactivity deadline."
class AwaitInactivity(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        state = STATE.get(context) or AuctionState()
        seconds = max(0, math.ceil((activity(state, context) + INACTIVITY - now()).total_seconds()))
        return Wait.until(Timer.by_duration(timedelta(seconds=seconds)))

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE.lock(),))

    def execute(self, context: Context, input: None) -> StepDecision:
        state = STATE.get(context) or AuctionState()
        STATE.set(context, end_unsold(state))
        return graceful_complete("unsold_inactivity")

# dex:group group-id:auction group-label:"Auction"
# dex:explanation text:"Finish an auction closed by an action."
class FinishAuction(Step[None]):
    def execute(self, context: Context, input: None) -> StepDecision:
        return graceful_complete("ended")

class AuctionFlow(Flow[None]):
    def __init__(self) -> None:
        self.wait = AwaitInactivity()
        self.finish = FinishAuction()

    def get_steps(self) -> StepList[None]:
        return StepList.start_step(self.wait).other_steps(self.finish)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATE)

    @rpc(lock_attributes=(STATE.lock(),))
    def place_bid(self, context: Context, input: Bid) -> RPCResult[Decision]:
        if not isinstance(input.bidder, str) or not input.bidder.strip():
            return RPCResult(Decision(False, "A bidder is required."))
        if type(input.amount_cents) is not int or input.amount_cents <= 0:
            return RPCResult(Decision(False, "The amount must be positive whole cents."))
        state = STATE.get(context) or AuctionState()
        if state.status != "open":
            return RPCResult(Decision(False, "The auction has ended."))
        if expired(state, context):
            STATE.set(context, end_unsold(state))
            return RPCResult(Decision(False, "The auction has ended due to inactivity."),
                             (StepMovement.of(FinishAuction, None),)).with_canceling_steps(AwaitInactivity)
        sequence = state.total_bids + 1
        bid = Bid(input.bidder, input.amount_cents, sequence)
        STATE.set(context, AuctionState("open", "", "", now().isoformat(), sequence,
                                        (state.bids + [bid])[-MAX_BIDS:]))
        return RPCResult(Decision(True, "Accepted.", sequence),
                         (StepMovement.of(AwaitInactivity, None),)).with_canceling_steps(AwaitInactivity)

    @rpc(lock_attributes=(STATE.lock(),))
    def close_auction(self, context: Context, input: str) -> RPCResult[Decision]:
        state = STATE.get(context) or AuctionState()
        if state.status != "open":
            return RPCResult(Decision(False, "The auction has ended."))
        if expired(state, context):
            STATE.set(context, end_unsold(state))
            result = Decision(False, "The auction has ended due to inactivity.")
        else:
            STATE.set(context, AuctionState("ended", "seller_closed", input, state.last_activity,
                                            state.total_bids, state.bids))
            result = Decision(True, "Closed.")
        return RPCResult(result, (StepMovement.of(FinishAuction, None),)).with_canceling_steps(AwaitInactivity)

    @rpc
    def get_bid_page(self, context: Context, input: int) -> RPCResult[BidPage]:
        if input < 0:
            raise ValueError("before sequence must be nonnegative")
        state = STATE.get(context) or AuctionState()
        eligible = [bid for bid in reversed(state.bids) if input == 0 or bid.sequence < input]
        page = eligible[:50]
        return RPCResult(BidPage(page, page[-1].sequence if len(eligible) > 50 else 0))
