"""Purchase order supplier-answer process.

First of: supplier confirmation, supplier decline, buyer cancellation, or the
48-hour Timer decides the outcome. Later arrivals never change it.
"""
from collections.abc import Callable
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    Attribute, Channel, Context, Flow, PersistenceSchema, RPCResult, Step,
    StepDecision, StepList, StepOptions, Timer, Wait, go_to, graceful_complete, rpc,
)

from .services import FulfilmentReceipt, hand_off_to_fulfilment

ANSWER_DEADLINE = timedelta(hours=48)
TIMER_ID = "supplier-answer-deadline"

AWAITING, CONFIRMED, DECLINED, CANCELLED = "awaiting", "confirmed", "declined", "cancelled"


@dataclass(frozen=True)
class PurchaseOrderRequest:
    purchase_order_id: str
    supplier_id: str
    description: str = ""


@dataclass(frozen=True)
class Answer:
    note: str = ""


@dataclass(frozen=True)
class Decision:
    outcome: str
    note: str
    decided_by: str  # supplier | buyer | timeout


@dataclass(frozen=True)
class AnswerAccepted:
    accepted: bool
    outcome: str  # current outcome: "awaiting" or the final one


# Channel order is the priority order when several are ready at once.
CONFIRMATIONS = Channel("confirmations", Answer)
DECLINES = Channel("declines", Answer)
BUYER_CANCELLATIONS = Channel("buyer-cancellations", Answer)

OUTCOME = Attribute("outcome", str)  # awaiting | confirmed | declined | cancelled
OUTCOME_NOTE = Attribute("outcome-note", str)
DECIDED_BY = Attribute("decided-by", str)
FULFILMENT_REFERENCE = Attribute("fulfilment-reference", str)


# dex:group group-id:decision group-label:"Decision"
# dex:explanation text:"Record the first of confirmation, decline, buyer cancellation or the 48h deadline."
class AwaitSupplierAnswer(Step[PurchaseOrderRequest]):
    def wait_for(self, context: Context, input: PurchaseOrderRequest) -> Wait:
        return Wait.any_of(
            CONFIRMATIONS.for_one(),
            DECLINES.for_one(),
            BUYER_CANCELLATIONS.for_one(),
            Timer.by_duration(ANSWER_DEADLINE, condition_id=TIMER_ID),
        )

    def execute(self, context: Context, input: PurchaseOrderRequest) -> StepDecision:
        if context.has_timer_fired():
            decision = Decision(CANCELLED, "No supplier answer within 48 hours", "timeout")
        elif CONFIRMATIONS.results(context):
            decision = Decision(CONFIRMED, CONFIRMATIONS.results(context)[0].note, "supplier")
        elif DECLINES.results(context):
            decision = Decision(DECLINED, DECLINES.results(context)[0].note, "supplier")
        else:
            decision = Decision(CANCELLED, BUYER_CANCELLATIONS.results(context)[0].note, "buyer")
        OUTCOME.set(context, decision.outcome)
        OUTCOME_NOTE.set(context, decision.note)
        DECIDED_BY.set(context, decision.decided_by)
        if decision.outcome == CONFIRMED:
            return go_to(HandOffToFulfilment, input)
        return go_to(ClosePurchaseOrder, decision)


# dex:group group-id:fulfilment group-label:"Fulfilment"
# dex:explanation text:"Hand the confirmed purchase order to the fulfilment service."
class HandOffToFulfilment(Step[PurchaseOrderRequest]):
    def __init__(self, hand_off: Callable[[str, str], FulfilmentReceipt]) -> None:
        self._hand_off = hand_off

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(seconds=30))

    def execute(self, context: Context, input: PurchaseOrderRequest) -> StepDecision:
        # Idempotency identity: the purchase order id.
        receipt = self._hand_off(input.purchase_order_id, input.supplier_id)
        FULFILMENT_REFERENCE.set(context, receipt.reference)
        return graceful_complete(Decision(CONFIRMED, OUTCOME_NOTE.get(context), DECIDED_BY.get(context)))


# dex:group group-id:closing group-label:"Closing"
# dex:explanation text:"Close a declined or cancelled purchase order."
class ClosePurchaseOrder(Step[Decision]):
    def execute(self, context: Context, input: Decision) -> StepDecision:
        return graceful_complete(input)


class PurchaseOrderFlow(Flow[PurchaseOrderRequest]):
    def __init__(
        self,
        hand_off: Callable[[str, str], FulfilmentReceipt] = hand_off_to_fulfilment,
    ) -> None:
        self.await_supplier_answer = AwaitSupplierAnswer()
        self.hand_off_to_fulfilment = HandOffToFulfilment(hand_off)
        self.close_purchase_order = ClosePurchaseOrder()

    def get_steps(self) -> StepList[PurchaseOrderRequest]:
        return StepList.start_step(self.await_supplier_answer).other_steps(
            self.hand_off_to_fulfilment, self.close_purchase_order
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            OUTCOME, OUTCOME_NOTE, DECIDED_BY, FULFILMENT_REFERENCE,
            CONFIRMATIONS, DECLINES, BUYER_CANCELLATIONS,
        )

    # RPCs only publish; the waiting Step decides. A late call after the outcome
    # is reported as not accepted and never changes it.
    @rpc(timeout=timedelta(seconds=10))
    def confirm_purchase_order(self, context: Context, answer: Answer) -> RPCResult[AnswerAccepted]:
        return self._publish(context, CONFIRMATIONS, answer)

    @rpc(timeout=timedelta(seconds=10))
    def decline_purchase_order(self, context: Context, answer: Answer) -> RPCResult[AnswerAccepted]:
        return self._publish(context, DECLINES, answer)

    @rpc(timeout=timedelta(seconds=10))
    def cancel_purchase_order(self, context: Context, answer: Answer) -> RPCResult[AnswerAccepted]:
        return self._publish(context, BUYER_CANCELLATIONS, answer)

    @staticmethod
    def _publish(context: Context, channel: Channel[Answer], answer: Answer) -> RPCResult[AnswerAccepted]:
        current = OUTCOME.get(context)
        if current and current != AWAITING:
            return RPCResult(AnswerAccepted(False, current))
        channel.publish(context, answer)
        return RPCResult(AnswerAccepted(True, AWAITING))
