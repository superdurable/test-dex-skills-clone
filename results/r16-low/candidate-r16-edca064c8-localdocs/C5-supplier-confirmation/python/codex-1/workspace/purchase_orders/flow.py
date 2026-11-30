from dataclasses import dataclass, replace
from datetime import timedelta
from time import time_ns
from typing import Literal, Protocol

from dex import (
    Attribute, Channel, Context, Flow, PersistenceSchema, RPCResult,
    Step, StepDecision, StepList, StepOptions, Timer, Wait,
    go_to, graceful_complete, rpc,
)

SECOND_NS = 1_000_000_000
RESPONSE_WINDOW = timedelta(hours=48)
MAX_NOTE_LENGTH = 500

Outcome = Literal["waiting", "confirmed", "declined", "cancelled"]
Reason = Literal["supplier_confirmation", "supplier_decline", "buyer_cancel", "deadline"]


@dataclass(frozen=True)
class OrderState:
    purchase_order_number: str
    deadline_ns: int
    status: Outcome = "waiting"
    reason: Reason | None = None
    note: str | None = None
    decided_at_ns: int | None = None
    fulfilment_number: str | None = None


@dataclass(frozen=True)
class SupplierDecline:
    admitted_at_ns: int
    note: str

    @property
    def tie_ends_ns(self) -> int:
        return (self.admitted_at_ns // SECOND_NS + 1) * SECOND_NS


@dataclass(frozen=True)
class Action:
    kind: Literal["confirm", "decline", "cancel"]
    note: str | None = None


@dataclass(frozen=True)
class ActionResult:
    accepted: bool
    state: OrderState


class OutcomeArchive(Protocol):
    def record(self, state: OrderState) -> OrderState: ...

    def get(self, order_number: str) -> OrderState | None: ...


class FulfilmentService(Protocol):
    def hand_off(self, order_number: str) -> str: ...


ORDER = Attribute("order", OrderState)
DECLINE = Attribute("pending-decline", SupplierDecline)
ACTION_RECEIVED = Channel("action-received", bool)
FULFILMENT_NUMBER = Attribute("fulfilment-number", str)


def order_state(context: Context) -> OrderState:
    state = ORDER.get(context)
    if state is None:
        raise ValueError("Start purchase orders with the controller to initialise their state.")
    return state


def validate_action(action: Action) -> None:
    if action.kind == "cancel" and action.note is None:
        return
    if action.kind not in ("confirm", "decline"):
        raise ValueError("Invalid purchase order action.")
    if not isinstance(action.note, str) or not action.note.strip():
        raise ValueError("Supplier replies require a note.")
    if len(action.note) > MAX_NOTE_LENGTH:
        raise ValueError(f"Supplier notes may contain at most {MAX_NOTE_LENGTH} characters.")


# dex:group group-id:decision group-label:"Decide purchase order"
# dex:explanation text:"Wait for an order action or the deadline, then settle the decision."
class AwaitAnswer(Step[None]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(ORDER.lock(),))

    def wait_for(self, context: Context, input: None) -> Wait:
        state = order_state(context)
        if state.status != "waiting":
            return Wait.skip_immediately()

        deadline = state.deadline_ns
        decline = DECLINE.get(context)
        if decline is not None:
            deadline = min(deadline, decline.tie_ends_ns)
        remaining = deadline - time_ns()
        if remaining <= 0:
            return Wait.skip_immediately()
        seconds = (remaining + SECOND_NS - 1) // SECOND_NS
        return Wait.any_of(ACTION_RECEIVED.for_one(), Timer.by_duration(timedelta(seconds=seconds)))

    def execute(self, context: Context, input: None) -> StepDecision:
        state = order_state(context)
        if state.status != "waiting":
            return go_to(ArchiveOutcome, None)

        now = time_ns()
        decline = DECLINE.get(context)
        if decline is not None and now >= min(state.deadline_ns, decline.tie_ends_ns):
            ORDER.set(context, replace(
                state, status="declined", reason="supplier_decline",
                note=decline.note, decided_at_ns=decline.admitted_at_ns,
            ))
            return go_to(ArchiveOutcome, None)
        if now >= state.deadline_ns:
            ORDER.set(context, replace(
                state, status="cancelled", reason="deadline", decided_at_ns=state.deadline_ns,
            ))
            return go_to(ArchiveOutcome, None)
        return go_to(AwaitAnswer, None)


# dex:group group-id:closure group-label:"Close or hand off"
# dex:explanation text:"Preserve the decision by purchase order number after the Dex run closes."
class ArchiveOutcome(Step[None]):
    def __init__(self, archive: OutcomeArchive) -> None:
        self.archive = archive

    def execute(self, context: Context, input: None) -> StepDecision:
        state = order_state(context)
        self.archive.record(state)
        if state.status == "confirmed":
            return go_to(HandOffToFulfilment, None)
        return graceful_complete(state)


# dex:group group-id:closure group-label:"Close or hand off"
# dex:explanation text:"Send confirmed purchase orders to fulfilment and save the returned reference."
class HandOffToFulfilment(Step[None]):
    def __init__(self, archive: OutcomeArchive, fulfilment: FulfilmentService) -> None:
        self.archive = archive
        self.fulfilment = fulfilment

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(seconds=30))

    def execute(self, context: Context, input: None) -> StepDecision:
        state = order_state(context)
        archived = self.archive.get(state.purchase_order_number)
        if archived is not None and archived.fulfilment_number is not None:
            updated = archived
        else:
            number = self.fulfilment.hand_off(state.purchase_order_number)
            updated = self.archive.record(replace(state, fulfilment_number=number))
        FULFILMENT_NUMBER.set(context, updated.fulfilment_number)
        return graceful_complete(updated)


class PurchaseOrderFlow(Flow[None]):
    def __init__(self, archive: OutcomeArchive, fulfilment: FulfilmentService) -> None:
        self.await_answer = AwaitAnswer()
        self.archive_outcome = ArchiveOutcome(archive)
        self.hand_off = HandOffToFulfilment(archive, fulfilment)

    def get_steps(self) -> StepList[None]:
        return StepList.start_step(self.await_answer).other_steps(self.archive_outcome, self.hand_off)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(ORDER, DECLINE, ACTION_RECEIVED, FULFILMENT_NUMBER)

    @rpc(lock_attributes=(ORDER.lock(),))
    def submit_action(self, context: Context, action: Action) -> RPCResult[ActionResult]:
        validate_action(action)
        state = order_state(context)
        now = time_ns()
        if state.status != "waiting" or now >= state.deadline_ns:
            return RPCResult(ActionResult(False, state))

        decline = DECLINE.get(context)
        if decline is not None:
            if action.kind != "confirm" or now >= decline.tie_ends_ns:
                return RPCResult(ActionResult(False, state))
        elif action.kind == "decline":
            assert action.note is not None
            DECLINE.set(context, SupplierDecline(now, action.note.strip()))
            ACTION_RECEIVED.publish(context, True)
            return RPCResult(ActionResult(True, state))

        if action.kind == "confirm":
            assert action.note is not None
            state = replace(
                state, status="confirmed", reason="supplier_confirmation",
                note=action.note.strip(), decided_at_ns=now,
            )
        else:
            state = replace(state, status="cancelled", reason="buyer_cancel", decided_at_ns=now)
        ORDER.set(context, state)
        ACTION_RECEIVED.publish(context, True)
        return RPCResult(ActionResult(True, state))
