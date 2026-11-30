from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from decimal import Decimal, InvalidOperation
from math import ceil

from dex import (
    Attribute, AttributeMap, Channel, Context, Flow, PersistenceSchema, RPCResult,
    Step, StepDecision, StepList, StepMovement, StepOptions, Timer, Wait,
    force_complete, force_complete_if_channels_empty, go_to, go_to_many, rpc,
)

PAGE_SIZE = 50
RETAINED_BIDS = 2_000
IDLE_WINDOW = timedelta(days=30)
CLOSED = "The auction has ended."


@dataclass(frozen=True)
class BidRequest:
    ticket: str
    bidder: str | None
    amount_usd: str | None


@dataclass(frozen=True)
class CloseRequest:
    ticket: str
    note: str


@dataclass(frozen=True)
class Admission:
    refusal: str | None = None
    after_sequence: int | None = None


@dataclass(frozen=True)
class Action:
    ticket: str
    bidder: str = ""
    amount_usd: str = ""
    closing_note: str | None = None


@dataclass(frozen=True)
class Bid:
    sequence: int
    ticket: str
    bidder: str
    amount_usd: str
    accepted_at: datetime


@dataclass(frozen=True)
class Ledger:
    last_sequence: int
    deadline: datetime
    highest_bid: Bid | None = None


@dataclass(frozen=True)
class Ending:
    reason: str
    ended_at: datetime
    sold: bool
    closing_note: str | None = None
    winning_bid: Bid | None = None
    ticket: str | None = None


ACTIONS = Channel("auction-actions", Action)
LEDGER = Attribute("ledger", Ledger)
PAGES = AttributeMap("bid-pages", list[Bid])
RECEIPTS = AttributeMap("bid-receipts", int)


def chunk(sequence: int) -> int:
    return (sequence - 1) // PAGE_SIZE


def oldest_retained(last_sequence: int) -> int:
    return max(1, last_sequence - RETAINED_BIDS + 1)


def ledger(context: Context) -> Ledger:
    return LEDGER.get(context) or Ledger(0, context.flow_started_at + IDLE_WINDOW)


def bid_details(input: BidRequest) -> tuple[str, str]:
    bidder = (input.bidder or "").strip()
    if not bidder:
        raise ValueError("A bidder is required.")
    try:
        amount = Decimal((input.amount_usd or "").strip())
    except InvalidOperation:
        raise ValueError("The amount must be a positive US-dollar value.") from None
    if not amount.is_finite() or amount <= 0:
        raise ValueError("The amount must be a positive US-dollar value.")
    return bidder, str(amount)


# dex:group group-id:auction group-label:"Open auction"
# dex:explanation text:"Wait for bids, a seller close, or the inactivity deadline."
class AwaitAuctionAction(Step[bool]):
    def wait_for(self, context: Context, input: bool) -> Wait:
        if input:
            return Wait.until(ACTIONS.for_range(at_least=1, at_most=PAGE_SIZE))
        remaining = ledger(context).deadline - datetime.now(UTC)
        seconds = max(1, ceil(remaining.total_seconds()))
        return Wait.any_of(
            ACTIONS.for_range(at_least=1, at_most=PAGE_SIZE),
            Timer.by_duration(timedelta(seconds=seconds)),
        )

    def execute(self, context: Context, input: bool) -> StepDecision:
        if context.has_timer_fired():
            return go_to(CloseIdleAuction, None)
        actions = list(ACTIONS.results(context))
        if not actions:
            raise RuntimeError("The auction wait returned without an action.")
        last = ledger(context).last_sequence
        keys = set(range(chunk(last + 1), chunk(last + len(actions)) + 1))
        first = oldest_retained(last)
        next_first = oldest_retained(last + len(actions))
        if first < next_first:
            keys.update(range(chunk(first), chunk(next_first - 1) + 1))
        options = StepOptions(
            execute_load_attribute_map_instances=tuple(PAGES.load(str(key)) for key in sorted(keys)),
        )
        return go_to_many(StepMovement.of(RecordAuctionActions, actions, options=options))


# dex:group group-id:auction group-label:"Open auction"
# dex:explanation text:"Record bids in order, trim the ledger, and apply a seller close."
class RecordAuctionActions(Step[list[Action]]):
    def execute(self, context: Context, input: list[Action]) -> StepDecision:
        state = ledger(context)
        accepted_at = datetime.now(UTC)
        last = state.last_sequence
        highest = state.highest_bid
        changed: dict[int, list[Bid]] = {}
        ending = None

        def read_chunk(key: int) -> list[Bid]:
            if key not in changed:
                changed[key] = list(PAGES.get(context, str(key)) or ())
            return changed[key]

        for action in input:
            if action.closing_note is not None:
                ending = Ending("seller", accepted_at, highest is not None,
                                action.closing_note, highest, action.ticket)
                break
            last += 1
            bid = Bid(last, action.ticket, action.bidder, action.amount_usd, accepted_at)
            read_chunk(chunk(last)).append(bid)
            RECEIPTS.set(context, action.ticket, last)
            if highest is None or Decimal(bid.amount_usd) > Decimal(highest.amount_usd):
                highest = bid

        first = oldest_retained(last)
        previous_first = oldest_retained(state.last_sequence)
        if previous_first < first:
            for key in range(chunk(previous_first), chunk(first - 1) + 1):
                read_chunk(key)
        for key, bids in changed.items():
            retained = []
            for bid in bids:
                if bid.sequence < first:
                    RECEIPTS.delete(context, bid.ticket)
                else:
                    retained.append(bid)
            if retained:
                PAGES.set(context, str(key), retained)
            else:
                PAGES.delete(context, str(key))

        if last > state.last_sequence:
            LEDGER.set(context, Ledger(last, accepted_at + IDLE_WINDOW, highest))
        if ending is not None:
            return force_complete(ending)
        return go_to(AwaitAuctionAction, False)


# dex:group group-id:auction group-label:"Open auction"
# dex:explanation text:"End unsold when the inactivity timer has fired and the queue is empty."
class CloseIdleAuction(Step[None]):
    def execute(self, context: Context, input: None) -> StepDecision:
        ending = Ending("inactivity", context.first_attempt_at, False)
        return force_complete_if_channels_empty(
            ending, StepMovement.of(AwaitAuctionAction, True), ACTIONS,
        )


class Auction(Flow[bool]):
    def __init__(self) -> None:
        self.await_action = AwaitAuctionAction()
        self.record_actions = RecordAuctionActions()
        self.close_idle = CloseIdleAuction()

    def get_steps(self) -> StepList[bool]:
        return StepList.start_step(self.await_action).other_steps(self.record_actions, self.close_idle)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(ACTIONS, LEDGER, PAGES, RECEIPTS)

    @rpc
    def submit_bid(self, context: Context, input: BidRequest) -> RPCResult[Admission]:
        try:
            bidder, amount = bid_details(input)
        except ValueError as error:
            return RPCResult(Admission(str(error)))
        return self._queue(context, Action(input.ticket, bidder, amount))

    @rpc
    def close_by_seller(self, context: Context, input: CloseRequest) -> RPCResult[Admission]:
        if not input.note.strip():
            return RPCResult(Admission("A closing note is required."))
        return self._queue(context, Action(input.ticket, closing_note=input.note.strip()))

    def _queue(self, context: Context, action: Action) -> RPCResult[Admission]:
        state = ledger(context)
        if datetime.now(UTC) >= state.deadline:
            return RPCResult(Admission("The inactivity deadline has passed."))
        ACTIONS.publish(context, action)
        return RPCResult(Admission(after_sequence=state.last_sequence))
