"""Purchase order supplier-answer process.

One Flow per purchase order; the Flow ID is the purchase order number.
"""
import json
import os
import urllib.request
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    Attribute, Channel, Context, Flow, PersistenceSchema, RPCResult, RetryPolicy,
    Step, StepDecision, StepList, StepOptions, Timer, Wait, go_to,
    graceful_complete, rpc,
)

ANSWER_TIMEOUT = timedelta(hours=48)
DEADLINE_TIMER_ID = "supplier-answer-deadline"

AWAITING = "awaiting_answer"
CONFIRMED = "confirmed"
DECLINED = "declined"
CANCELLED = "cancelled"


@dataclass(frozen=True)
class Answer:
    note: str = ""
    by: str = ""


@dataclass(frozen=True)
class PurchaseOrderOutcome:
    purchase_order_number: str
    outcome: str
    note: str = ""
    reason: str = ""


# Final decision: awaiting_answer | confirmed | declined | cancelled.
STATUS = Attribute("status", str)
NOTE = Attribute("note", str)
REASON = Attribute("reason", str)  # supplier_confirmed / supplier_declined / buyer_cancelled / supplier_timeout
FULFILMENT_NUMBER = Attribute("fulfilment-number", str)

CONFIRMATIONS = Channel("confirmations", Answer)
DECLINES = Channel("declines", Answer)
BUYER_CANCELS = Channel("buyer-cancels", Answer)


# dex:group group-id:answer group-label:"Supplier answer"
# dex:explanation text:"Wait for confirmation, decline, buyer cancel or the 48 hour deadline; the first one decides."
class AwaitSupplierAnswer(Step[str]):
    def wait_for(self, context: Context, input: str) -> Wait:
        # AnyOf ranks Timer first, then Channels in declaration order, so a
        # confirmation beats a decline that is ready in the same check.
        return Wait.any_of(
            Timer.by_duration(ANSWER_TIMEOUT, condition_id=DEADLINE_TIMER_ID),
            CONFIRMATIONS.for_one(),
            DECLINES.for_one(),
            BUYER_CANCELS.for_one(),
        )

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_load_channels=(CONFIRMATIONS,))

    def execute(self, context: Context, input: str) -> StepDecision:
        confirmation = None
        outcome, note, reason = CANCELLED, "", "supplier_timeout"
        if not context.has_timer_fired():
            confirmed = CONFIRMATIONS.results(context)
            if confirmed:
                confirmation = confirmed[0]
            else:
                # A confirmation that arrived in the same moment as the winning
                # decline/cancel still counts.
                pending = CONFIRMATIONS.pending_messages(context)
                if pending:
                    confirmation = pending[0].value
            declined = DECLINES.results(context)
            cancelled = BUYER_CANCELS.results(context)
            if declined:
                outcome, note, reason = DECLINED, declined[0].note, "supplier_declined"
            else:
                outcome, note, reason = CANCELLED, cancelled[0].note if cancelled else "", "buyer_cancelled"
        if confirmation is not None:
            STATUS.set(context, CONFIRMED)
            NOTE.set(context, confirmation.note)
            REASON.set(context, "supplier_confirmed")
            return go_to(HandOffToFulfilment, input)
        STATUS.set(context, outcome)
        NOTE.set(context, note)
        REASON.set(context, reason)
        return graceful_complete(PurchaseOrderOutcome(input, outcome, note, reason))


def _post_fulfilment(po: str) -> str:
    base = os.environ["DEX_TEST_SERVICES_URL"].rstrip("/")
    req = urllib.request.Request(
        base + "/fulfilment/purchase-orders",
        data=json.dumps({"purchase_order_number": po}).encode(),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        return json.loads(resp.read())["fulfilment_number"]


# dex:group group-id:fulfilment group-label:"Fulfilment"
# dex:explanation text:"Hand the confirmed purchase order to the fulfilment service."
class HandOffToFulfilment(Step[str]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=2),
            execute_retry=RetryPolicy(total_duration=timedelta(hours=4)),
        )

    def execute(self, context: Context, input: str) -> StepDecision:
        # Keyed by the PO number, so a repeat hands over the same order.
        number = FULFILMENT_NUMBER.get(context) or _post_fulfilment(input)
        FULFILMENT_NUMBER.set(context, number)
        return graceful_complete(
            PurchaseOrderOutcome(input, CONFIRMED, NOTE.get(context) or "", "supplier_confirmed")
        )


class PurchaseOrderFlow(Flow[str]):
    def __init__(self) -> None:
        self.await_supplier_answer = AwaitSupplierAnswer()
        self.hand_off_to_fulfilment = HandOffToFulfilment()

    def get_steps(self) -> StepList[str]:
        return StepList.start_step(self.await_supplier_answer).other_steps(self.hand_off_to_fulfilment)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            STATUS, NOTE, REASON, FULFILMENT_NUMBER, CONFIRMATIONS, DECLINES, BUYER_CANCELS
        )

    def _answer(self, context: Context, channel: Channel, answer: Answer) -> RPCResult[str]:
        current = STATUS.get(context)
        if current and current != AWAITING:
            return RPCResult(f"too_late:{current}")
        channel.publish(context, answer)
        return RPCResult("accepted")

    @rpc(timeout=timedelta(seconds=10))
    def confirm_purchase_order(self, context: Context, answer: Answer) -> RPCResult[str]:
        return self._answer(context, CONFIRMATIONS, answer)

    @rpc(timeout=timedelta(seconds=10))
    def decline_purchase_order(self, context: Context, answer: Answer) -> RPCResult[str]:
        return self._answer(context, DECLINES, answer)

    @rpc(timeout=timedelta(seconds=10))
    def cancel_purchase_order(self, context: Context, answer: Answer) -> RPCResult[str]:
        return self._answer(context, BUYER_CANCELS, answer)
