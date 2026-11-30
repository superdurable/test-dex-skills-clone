"""Purchase-order supplier answer process, built with Dex."""
import os
from dataclasses import dataclass
from datetime import timedelta

import httpx
from dex import (
    AsyncContext, Attribute, Channel, Context, Flow, PersistenceSchema, RetryPolicy,
    RPCResult, Step, StepDecision, StepList, StepOptions, Timer, Wait,
    dead_end, go_to, graceful_complete, rpc,
)

ANSWER_DEADLINE = timedelta(hours=48)
DEADLINE_TIMER_ID = "answer-deadline"


@dataclass(frozen=True)
class PurchaseOrderRequest:
    purchase_order_number: str


@dataclass(frozen=True)
class Answer:
    note: str = ""


@dataclass(frozen=True)
class Decision:
    outcome: str  # CONFIRMED | DECLINED | CANCELLED
    note: str
    reason: str   # SUPPLIER_CONFIRMED | SUPPLIER_DECLINED | BUYER_CANCELLED | NO_ANSWER_IN_48H


@dataclass(frozen=True)
class RpcReply:
    """accepted=False means the outcome was already decided (or is being decided)."""
    accepted: bool
    outcome: str = ""  # final outcome when known, "" while still pending


@dataclass(frozen=True)
class PoView:
    purchase_order_number: str
    outcome: str  # PENDING | CONFIRMED | DECLINED | CANCELLED
    reason: str
    note: str
    fulfilment_status: str  # NOT_APPLICABLE | PENDING | HANDED_OVER | FAILED
    fulfilment_number: str


PO_NUMBER = Attribute("po-number", str)
OUTCOME = Attribute("outcome", str)            # unset == PENDING
REASON = Attribute("outcome-reason", str)
NOTE = Attribute("outcome-note", str)
FULFILMENT_STATUS = Attribute("fulfilment-status", str)
FULFILMENT_NUMBER = Attribute("fulfilment-number", str)
WINDOW_CLOSED = Attribute("answer-window-closed", bool)

CONFIRMATIONS = Channel("confirmations", Answer)
DECLINES = Channel("declines", Answer)
CANCELLATIONS = Channel("buyer-cancellations", Answer)


def _status_of(context: Context) -> str:
    return OUTCOME.get(context) or ""


# dex:group group-id:answer group-label:"Supplier answer"
# dex:explanation text:"Close the order on the first of confirm, decline, buyer cancel, or 48 hours."
class AwaitSupplierAnswer(Step[PurchaseOrderRequest]):
    def wait_for(self, context: Context, input: PurchaseOrderRequest) -> Wait:
        # Same-check ties resolve in declaration order (confirmation first).
        return Wait.any_of(
            CONFIRMATIONS.for_one(),
            DECLINES.for_one(),
            CANCELLATIONS.for_one(),
            Timer.by_duration(ANSWER_DEADLINE, condition_id=DEADLINE_TIMER_ID),
        )

    def get_step_options(self) -> StepOptions:
        # Takes the window lock the answering RPCs take; no external calls here.
        return StepOptions(
            execute_lock_attributes=(WINDOW_CLOSED.lock(),),
            execute_load_channels=(CONFIRMATIONS, DECLINES, CANCELLATIONS),
            execute_retry=RetryPolicy(maximum_attempts=5),
            execute_method_timeout=timedelta(seconds=30),
        )

    def execute(self, context: Context, input: PurchaseOrderRequest) -> StepDecision:
        WINDOW_CLOSED.set(context, True)  # nothing arriving later changes the outcome
        confirm = CONFIRMATIONS.results(context)
        decline = DECLINES.results(context)
        cancel = CANCELLATIONS.results(context)
        # Answers admitted before the window closed but still pending (they raced the winner).
        late_confirm = CONFIRMATIONS.pending_messages(context)
        late_decline = DECLINES.pending_messages(context)
        late_cancel = CANCELLATIONS.pending_messages(context)

        # Priority at the same moment: confirmation, decline, buyer cancel, then 48h timeout.
        note = ""
        if confirm or late_confirm:
            note = (confirm[0] if confirm else late_confirm[0].value).note
            decision = Decision("CONFIRMED", note, "SUPPLIER_CONFIRMED")
        elif decline or late_decline:
            note = (decline[0] if decline else late_decline[0].value).note
            decision = Decision("DECLINED", note, "SUPPLIER_DECLINED")
        elif cancel or late_cancel:
            note = (cancel[0] if cancel else late_cancel[0].value).note
            decision = Decision("CANCELLED", note, "BUYER_CANCELLED")
        else:
            decision = Decision("CANCELLED", "No answer within 48 hours", "NO_ANSWER_IN_48H")

        OUTCOME.set(context, decision.outcome)
        REASON.set(context, decision.reason)
        NOTE.set(context, decision.note)
        if decision.outcome == "CONFIRMED":
            FULFILMENT_STATUS.set(context, "PENDING")
            return go_to(HandOverToFulfilment, input)
        FULFILMENT_STATUS.set(context, "NOT_APPLICABLE")
        return graceful_complete(decision.outcome)


# dex:group group-id:fulfilment group-label:"Fulfilment"
# dex:explanation text:"Hand the confirmed purchase order to the fulfilment service."
class HandOverToFulfilment(Step[PurchaseOrderRequest]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=30),
            heartbeat_timeout=timedelta(seconds=60),
            execute_retry=RetryPolicy(maximum_attempts=8, total_duration=timedelta(hours=1)),
        ).on_execute_failure_proceed_to(RecordFulfilmentFailure)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: PurchaseOrderRequest
    ) -> StepDecision:
        base = os.environ["DEX_TEST_SERVICES_URL"].rstrip("/")
        # The purchase order number is the stable key across retries and runs.
        async with httpx.AsyncClient(timeout=20) as http:
            resp = await http.post(
                f"{base}/fulfilment/purchase-orders",
                json={"purchase_order_number": input.purchase_order_number},
            )
        resp.raise_for_status()
        number = resp.json()["fulfilment_number"]
        FULFILMENT_NUMBER.set(context, number)
        FULFILMENT_STATUS.set(context, "HANDED_OVER")
        return graceful_complete("CONFIRMED")


# dex:group group-id:fulfilment group-label:"Fulfilment"
# dex:explanation text:"Record that fulfilment could not take the order after all retries."
class RecordFulfilmentFailure(Step[PurchaseOrderRequest]):
    def execute(self, context: Context, input: PurchaseOrderRequest) -> StepDecision:
        FULFILMENT_STATUS.set(context, "FAILED")
        return graceful_complete("CONFIRMED")


class PurchaseOrderFlow(Flow[PurchaseOrderRequest]):
    def __init__(self) -> None:
        self.await_supplier_answer = AwaitSupplierAnswer()
        self.hand_over = HandOverToFulfilment()
        self.record_failure = RecordFulfilmentFailure()

    def get_steps(self) -> StepList[PurchaseOrderRequest]:
        return StepList.start_step(self.await_supplier_answer).other_steps(
            self.hand_over, self.record_failure
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            PO_NUMBER, OUTCOME, REASON, NOTE, FULFILMENT_STATUS, FULFILMENT_NUMBER,
            WINDOW_CLOSED, CONFIRMATIONS, DECLINES, CANCELLATIONS,
        )

    def _answer(self, context: Context, channel: Channel[Answer], answer: Answer) -> RPCResult[RpcReply]:
        if WINDOW_CLOSED.get(context):
            return RPCResult(RpcReply(False, OUTCOME.get(context) or ""))
        # Window stays open until the deciding Execute, so racing answers are ranked there.
        channel.publish(context, answer)
        return RPCResult(RpcReply(True, ""))

    @rpc(timeout=timedelta(seconds=10), lock_attributes=(WINDOW_CLOSED.lock(),), is_transactional=True)
    def confirm_purchase_order(self, context: Context, answer: Answer) -> RPCResult[RpcReply]:
        return self._answer(context, CONFIRMATIONS, answer)

    @rpc(timeout=timedelta(seconds=10), lock_attributes=(WINDOW_CLOSED.lock(),), is_transactional=True)
    def decline_purchase_order(self, context: Context, answer: Answer) -> RPCResult[RpcReply]:
        return self._answer(context, DECLINES, answer)

    @rpc(timeout=timedelta(seconds=10), lock_attributes=(WINDOW_CLOSED.lock(),), is_transactional=True)
    def cancel_purchase_order(self, context: Context, answer: Answer) -> RPCResult[RpcReply]:
        return self._answer(context, CANCELLATIONS, answer)


PURCHASE_ORDER_FLOW = PurchaseOrderFlow()
