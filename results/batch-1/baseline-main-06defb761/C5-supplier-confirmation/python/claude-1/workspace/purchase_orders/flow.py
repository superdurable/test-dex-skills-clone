"""Purchase order supplier-answer process.

The first of confirmation, decline, buyer cancellation, or the answer deadline
decides the outcome. The outcome is recorded once, in an Attribute, by the RPC
or Step that wins; every later attempt is rejected and changes nothing.
"""
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from enum import Enum

from dex import (
    Attribute, Channel, Context, Flow, PersistenceSchema, RPCResult, Step,
    StepDecision, StepList, StepOptions, Timer, Wait, go_to, graceful_complete,
    rpc,
)

from .services import FulfilmentReceipt, submit_to_fulfilment

ANSWER_DEADLINE = timedelta(hours=48)


class Outcome(str, Enum):
    CONFIRMED = "confirmed"
    DECLINED = "declined"
    CANCELLED = "cancelled"


class CancelReason(str, Enum):
    SUPPLIER_TIMEOUT = "supplier_timeout"
    BUYER_CANCELLED = "buyer_cancelled"


@dataclass(frozen=True)
class PurchaseOrderRequest:
    purchase_order_id: str
    supplier_id: str
    buyer_id: str


@dataclass(frozen=True)
class OutcomeRecord:
    """Final outcome. Written once; never changed."""
    outcome: str  # an Outcome value
    note: str = ""
    decided_by: str = ""  # supplier, buyer, or system
    cancel_reason: str = ""  # a CancelReason value, only for cancelled


@dataclass(frozen=True)
class SupplierAnswer:
    note: str


@dataclass(frozen=True)
class BuyerCancellation:
    buyer_id: str
    note: str = ""


@dataclass(frozen=True)
class AnswerResult:
    """Result of an answer or cancellation RPC."""
    accepted: bool
    outcome: OutcomeRecord | None  # the deciding outcome, ours or the earlier one


OUTCOME = Attribute("purchase-order-outcome", OutcomeRecord)
FULFILMENT_REFERENCE = Attribute("fulfilment-reference", str)
OUTCOME_RECORDED = Channel("outcome-recorded", str)


# dex:group group-id:answer group-label:"Supplier answer"
# dex:explanation text:"Wait for a confirmation, decline, buyer cancellation, or the 48 hour deadline; the first one decides."
class AwaitOutcome(Step[PurchaseOrderRequest]):
    def __init__(self, answer_deadline: timedelta) -> None:
        self._answer_deadline = answer_deadline

    def wait_for(self, context: Context, input: PurchaseOrderRequest) -> Wait:
        return Wait.any_of(
            OUTCOME_RECORDED.for_one(),
            Timer.by_duration(self._answer_deadline),
        )

    def get_step_options(self) -> StepOptions:
        # Serialised with the RPCs that record an outcome.
        return StepOptions(execute_lock_attributes=(OUTCOME.lock(),))

    def execute(self, context: Context, input: PurchaseOrderRequest) -> StepDecision:
        record = OUTCOME.get(context)
        if record is None:
            # Nothing answered in time: the deadline decides.
            record = OutcomeRecord(
                outcome=Outcome.CANCELLED.value,
                note="No supplier answer within the deadline",
                decided_by="system",
                cancel_reason=CancelReason.SUPPLIER_TIMEOUT.value,
            )
            OUTCOME.set(context, record)
        if record.outcome == Outcome.CONFIRMED.value:
            return go_to(HandOffToFulfilment, input)
        return go_to(ClosePurchaseOrder, input)


# dex:group group-id:confirmed group-label:"Confirmed"
# dex:explanation text:"Hand the confirmed purchase order to the fulfilment service."
class HandOffToFulfilment(Step[PurchaseOrderRequest]):
    def __init__(
        self, submit: Callable[[str, str], FulfilmentReceipt] = submit_to_fulfilment
    ) -> None:
        self._submit = submit

    def execute(self, context: Context, input: PurchaseOrderRequest) -> StepDecision:
        receipt = self._submit(input.purchase_order_id, input.supplier_id)
        FULFILMENT_REFERENCE.set(context, receipt.reference)
        return graceful_complete(Outcome.CONFIRMED.value)


# dex:group group-id:closed group-label:"Closed"
# dex:explanation text:"Close a declined or cancelled purchase order."
class ClosePurchaseOrder(Step[PurchaseOrderRequest]):
    def execute(self, context: Context, input: PurchaseOrderRequest) -> StepDecision:
        record = OUTCOME.get(context)
        return graceful_complete(record.outcome if record else Outcome.CANCELLED.value)


class PurchaseOrderFlow(Flow[PurchaseOrderRequest]):
    def __init__(
        self,
        answer_deadline: timedelta = ANSWER_DEADLINE,
        submit: Callable[[str, str], FulfilmentReceipt] = submit_to_fulfilment,
    ) -> None:
        self._answer_deadline = answer_deadline
        self.await_outcome = AwaitOutcome(answer_deadline)
        self.hand_off_to_fulfilment = HandOffToFulfilment(submit)
        self.close_purchase_order = ClosePurchaseOrder()

    def get_steps(self) -> StepList[PurchaseOrderRequest]:
        return StepList.start_step(self.await_outcome).other_steps(
            self.hand_off_to_fulfilment, self.close_purchase_order
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(OUTCOME, FULFILMENT_REFERENCE, OUTCOME_RECORDED)

    def _record(self, context: Context, record: OutcomeRecord) -> AnswerResult:
        """First outcome wins. Runs under the OUTCOME lock, so it is serialised."""
        existing = OUTCOME.get(context)
        if existing is not None:
            return AnswerResult(accepted=False, outcome=existing)
        # An answer arriving after the deadline is late even if the timer has
        # not been processed yet.
        deadline = context.flow_started_at + self._answer_deadline
        if datetime.now(timezone.utc) >= deadline:
            return AnswerResult(accepted=False, outcome=None)
        OUTCOME.set(context, record)
        OUTCOME_RECORDED.publish(context, record.outcome)
        return AnswerResult(accepted=True, outcome=record)

    @rpc(lock_attributes=(OUTCOME.lock(),), is_transactional=True, timeout=timedelta(seconds=10))
    def confirm_purchase_order(self, context: Context, answer: SupplierAnswer) -> RPCResult[AnswerResult]:
        return RPCResult(self._record(context, OutcomeRecord(
            Outcome.CONFIRMED.value, answer.note, decided_by="supplier")))

    @rpc(lock_attributes=(OUTCOME.lock(),), is_transactional=True, timeout=timedelta(seconds=10))
    def decline_purchase_order(self, context: Context, answer: SupplierAnswer) -> RPCResult[AnswerResult]:
        return RPCResult(self._record(context, OutcomeRecord(
            Outcome.DECLINED.value, answer.note, decided_by="supplier")))

    @rpc(lock_attributes=(OUTCOME.lock(),), is_transactional=True, timeout=timedelta(seconds=10))
    def cancel_purchase_order(self, context: Context, cancellation: BuyerCancellation) -> RPCResult[AnswerResult]:
        return RPCResult(self._record(context, OutcomeRecord(
            Outcome.CANCELLED.value, cancellation.note, decided_by="buyer",
            cancel_reason=CancelReason.BUYER_CANCELLED.value)))
