"""Purchase order confirmation: the supplier answers within 48 hours or the PO is cancelled."""
import os
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

import httpx

from dex import (
    Attribute, Channel, Context, Flow, PersistenceSchema, RPCResult, Step, StepDecision,
    StepList, StepOptions, Timer, Wait, go_to, graceful_complete, rpc,
)

ANSWER_WINDOW = timedelta(hours=48)

AWAITING, CONFIRMED, DECLINED, CANCELLED = "awaiting", "confirmed", "declined", "cancelled"

STATUS = Attribute("po-status", str)
NOTE = Attribute("po-note", str)
REASON = Attribute("po-reason", str)  # supplier | buyer | timeout
FULFILMENT = Attribute("po-fulfilment-number", str)


@dataclass(frozen=True)
class PurchaseOrder:
    purchase_order_number: str


@dataclass(frozen=True)
class Answer:
    kind: str  # confirm | decline | cancel
    note: str = ""


@dataclass(frozen=True)
class AnswerReceipt:
    accepted: bool
    status: str
    note: str = ""


@dataclass(frozen=True)
class PoOutcome:
    purchase_order_number: str
    status: str
    note: str
    decided_by: str
    fulfilment_number: str


ANSWERS = Channel("po-answers", Answer)

_KIND_STATUS = {"confirm": CONFIRMED, "decline": DECLINED, "cancel": CANCELLED}
_KIND_REASON = {"confirm": "supplier", "decline": "supplier", "cancel": "buyer"}
_PRIORITY = ["confirm", "decline", "cancel"]  # a confirmation beats a simultaneous decline


def _outcome(context: Context, input: PurchaseOrder) -> PoOutcome:
    return PoOutcome(
        input.purchase_order_number, STATUS.get(context), NOTE.get(context) or "",
        REASON.get(context) or "", FULFILMENT.get(context) or "",
    )


class HandOverToFulfilment(Step[PurchaseOrder]):
    def execute(self, context: Context, input: PurchaseOrder) -> StepDecision:
        base = os.environ["DEX_TEST_SERVICES_URL"].rstrip("/")
        resp = httpx.post(
            f"{base}/fulfilment/purchase-orders",
            json={"purchase_order_number": input.purchase_order_number},
            timeout=30,
        )
        resp.raise_for_status()  # failure -> Dex retries; PO number identifies the hand-over
        FULFILMENT.set(context, resp.json()["fulfilment_number"])
        return graceful_complete(_outcome(context, input))


class AwaitAnswer(Step[PurchaseOrder]):
    def __init__(self, hand_over: Step[PurchaseOrder]) -> None:
        self.hand_over = hand_over

    def wait_for(self, context: Context, input: PurchaseOrder) -> Wait:
        return Wait.any_of(Timer.by_duration(ANSWER_WINDOW), ANSWERS.at_least(1))

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATUS.lock(),))

    # No external calls here: this runs under the status lock. First decision wins.
    def execute(self, context: Context, input: PurchaseOrder) -> StepDecision:
        if STATUS.get(context) not in (None, "", AWAITING):
            return graceful_complete(_outcome(context, input))
        if context.has_timer_fired():
            STATUS.set(context, CANCELLED)
            REASON.set(context, "timeout")
            NOTE.set(context, "No answer from supplier within 48 hours")
            return graceful_complete(_outcome(context, input))
        chosen = min(ANSWERS.results(context), key=lambda a: _PRIORITY.index(a.kind))
        STATUS.set(context, _KIND_STATUS[chosen.kind])
        REASON.set(context, _KIND_REASON[chosen.kind])
        NOTE.set(context, chosen.note)
        if chosen.kind == "confirm":
            return go_to(self.hand_over, input)
        return graceful_complete(_outcome(context, input))


class PurchaseOrderFlow(Flow[PurchaseOrder]):
    def __init__(self) -> None:
        self.hand_over = HandOverToFulfilment()
        self.await_answer = AwaitAnswer(self.hand_over)

    def get_steps(self) -> StepList[PurchaseOrder]:
        return StepList.start_step(self.await_answer).other_steps(self.hand_over)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATUS, NOTE, REASON, FULFILMENT, ANSWERS)

    def _answer(self, context: Context, answer: Answer) -> RPCResult[AnswerReceipt]:
        status = STATUS.get(context) or AWAITING
        if status != AWAITING:
            return RPCResult(AnswerReceipt(False, status, "already decided"))
        if context.flow_started_at + ANSWER_WINDOW <= datetime.now(timezone.utc):
            return RPCResult(AnswerReceipt(False, status, "answer window closed"))
        ANSWERS.publish(context, answer)
        return RPCResult(AnswerReceipt(True, status))

    @rpc(timeout=timedelta(seconds=15), lock_attributes=(STATUS.lock(),))
    def confirm(self, context: Context, note: str) -> RPCResult[AnswerReceipt]:
        return self._answer(context, Answer("confirm", note))

    @rpc(timeout=timedelta(seconds=15), lock_attributes=(STATUS.lock(),))
    def decline(self, context: Context, note: str) -> RPCResult[AnswerReceipt]:
        return self._answer(context, Answer("decline", note))

    @rpc(timeout=timedelta(seconds=15), lock_attributes=(STATUS.lock(),))
    def cancel(self, context: Context, note: str) -> RPCResult[AnswerReceipt]:
        return self._answer(context, Answer("cancel", note))
