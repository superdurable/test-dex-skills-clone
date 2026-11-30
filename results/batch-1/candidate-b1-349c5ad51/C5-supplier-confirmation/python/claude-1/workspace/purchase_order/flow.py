"""Supplier purchase order: the supplier answers, or 48 hours cancel it."""

from dataclasses import dataclass
from datetime import timedelta

from dex import (
    Attribute,
    Channel,
    Context,
    Flow,
    PersistenceSchema,
    RetryPolicy,
    RPCResult,
    Step,
    StepDecision,
    StepList,
    StepOptions,
    Timer,
    Wait,
    force_fail,
    go_to,
    graceful_complete,
    rpc,
)

ANSWER_DEADLINE = timedelta(hours=48)

STATUS_AWAITING = "awaiting_answer"
STATUS_CONFIRMED = "confirmed"
STATUS_DECLINED = "declined"
STATUS_CANCELLED = "cancelled"


@dataclass(frozen=True)
class PurchaseOrderRequest:
    purchase_order_id: str
    supplier_id: str


@dataclass(frozen=True)
class Answer:
    note: str


@dataclass(frozen=True)
class AnswerReceipt:
    """accepted is False when the purchase order was already decided."""

    accepted: bool
    status: str


@dataclass(frozen=True)
class PurchaseOrderOutcome:
    purchase_order_id: str
    status: str
    note: str


@dataclass(frozen=True)
class FulfilmentRequest:
    purchase_order_id: str
    supplier_id: str


class FulfilmentService:
    """Port to the fulfilment service (stubbed with a fixed result)."""

    def hand_off(self, purchase_order_id: str, supplier_id: str) -> str:
        return f"FUL-{purchase_order_id}"


STATUS = Attribute("status", str)
NOTE = Attribute("note", str)
FULFILMENT_REFERENCE = Attribute("fulfilment-reference", str)

CONFIRMATIONS = Channel("confirmations", Answer)
DECLINES = Channel("declines", Answer)
CANCELLATIONS = Channel("cancellations", Answer)


# dex:group group-id:answer group-label:"Supplier answer"
# dex:explanation text:"Mark the purchase order as awaiting the supplier's answer."
class OpenPurchaseOrder(Step[PurchaseOrderRequest]):
    def execute(self, context: Context, input: PurchaseOrderRequest) -> StepDecision:
        STATUS.set(context, STATUS_AWAITING)
        return go_to(AwaitSupplierAnswer, input)


# dex:group group-id:answer group-label:"Supplier answer"
# dex:explanation text:"Wait for the first of confirmation, decline, buyer cancellation or the 48 hour deadline, then decide."
class AwaitSupplierAnswer(Step[PurchaseOrderRequest]):
    def wait_for(self, context: Context, input: PurchaseOrderRequest) -> Wait:
        return Wait.any_of(
            CONFIRMATIONS.for_one(),
            DECLINES.for_one(),
            CANCELLATIONS.for_one(),
            Timer.by_duration(ANSWER_DEADLINE),
        )

    def execute(self, context: Context, input: PurchaseOrderRequest) -> StepDecision:
        confirmations = CONFIRMATIONS.results(context)
        if confirmations:
            # A confirmation wins every tie.
            STATUS.set(context, STATUS_CONFIRMED)
            NOTE.set(context, confirmations[0].note)
            return go_to(
                HandOffToFulfilment,
                FulfilmentRequest(input.purchase_order_id, input.supplier_id),
            )
        declines = DECLINES.results(context)
        if declines:
            STATUS.set(context, STATUS_DECLINED)
            NOTE.set(context, declines[0].note)
            return graceful_complete(STATUS_DECLINED)
        cancellations = CANCELLATIONS.results(context)
        if cancellations:
            STATUS.set(context, STATUS_CANCELLED)
            NOTE.set(context, cancellations[0].note)
            return graceful_complete(STATUS_CANCELLED)
        STATUS.set(context, STATUS_CANCELLED)
        NOTE.set(context, "No supplier answer within 48 hours.")
        return graceful_complete(STATUS_CANCELLED)


# dex:group group-id:fulfilment group-label:"Fulfilment"
# dex:explanation text:"Hand the confirmed purchase order to the fulfilment service."
class HandOffToFulfilment(Step[FulfilmentRequest]):
    def __init__(self, fulfilment: FulfilmentService) -> None:
        self.fulfilment = fulfilment

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=2),
            execute_retry=RetryPolicy(maximum_attempts=5),
        ).on_execute_failure_proceed_to(RecordHandOffFailure)

    def execute(self, context: Context, input: FulfilmentRequest) -> StepDecision:
        # The purchase order ID is the idempotency key of the hand-off.
        reference = self.fulfilment.hand_off(input.purchase_order_id, input.supplier_id)
        FULFILMENT_REFERENCE.set(context, reference)
        return graceful_complete(STATUS_CONFIRMED)


# dex:group group-id:fulfilment group-label:"Fulfilment"
# dex:explanation text:"Fail the run because the fulfilment hand-off was not accepted."
class RecordHandOffFailure(Step[FulfilmentRequest]):
    def execute(self, context: Context, input: FulfilmentRequest) -> StepDecision:
        failure = context.recovery_error
        detail = failure.detail if failure is not None else "unknown failure"
        return force_fail(f"fulfilment hand-off of {input.purchase_order_id} failed: {detail}")


class SupplierPurchaseOrderFlow(Flow[PurchaseOrderRequest]):
    def __init__(self, fulfilment: FulfilmentService) -> None:
        self.open_purchase_order = OpenPurchaseOrder()
        self.await_supplier_answer = AwaitSupplierAnswer()
        self.hand_off_to_fulfilment = HandOffToFulfilment(fulfilment)
        self.record_hand_off_failure = RecordHandOffFailure()

    def get_steps(self) -> StepList[PurchaseOrderRequest]:
        return StepList.start_step(self.open_purchase_order).other_steps(
            self.await_supplier_answer,
            self.hand_off_to_fulfilment,
            self.record_hand_off_failure,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            STATUS, NOTE, FULFILMENT_REFERENCE, CONFIRMATIONS, DECLINES, CANCELLATIONS
        )

    @rpc(timeout=timedelta(seconds=10))
    def confirm_purchase_order(self, context: Context, answer: Answer) -> RPCResult[AnswerReceipt]:
        status = STATUS.get(context)
        if status != STATUS_AWAITING:
            return RPCResult(AnswerReceipt(False, status))
        CONFIRMATIONS.publish(context, answer)
        return RPCResult(AnswerReceipt(True, status))

    @rpc(timeout=timedelta(seconds=10))
    def decline_purchase_order(self, context: Context, answer: Answer) -> RPCResult[AnswerReceipt]:
        status = STATUS.get(context)
        if status != STATUS_AWAITING:
            return RPCResult(AnswerReceipt(False, status))
        DECLINES.publish(context, answer)
        return RPCResult(AnswerReceipt(True, status))

    @rpc(timeout=timedelta(seconds=10))
    def cancel_purchase_order(self, context: Context, answer: Answer) -> RPCResult[AnswerReceipt]:
        status = STATUS.get(context)
        if status != STATUS_AWAITING:
            return RPCResult(AnswerReceipt(False, status))
        CANCELLATIONS.publish(context, answer)
        return RPCResult(AnswerReceipt(True, status))
