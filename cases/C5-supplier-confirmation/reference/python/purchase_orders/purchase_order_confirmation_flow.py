"""PurchaseOrderConfirmationFlow: the first of confirm, decline, buyer cancel, or 48 hours decides."""

from __future__ import annotations

from datetime import timedelta

from dex import (
    Channel,
    Context,
    Flow,
    PersistenceSchema,
    Step,
    StepDecision,
    StepList,
    Timer,
    Wait,
    go_to,
    graceful_complete,
    rpc,
)

from purchase_orders.fulfilment_service import FulfilmentServiceClient

SUPPLIER_ANSWER_DEADLINE = timedelta(hours=48)

# Declared in business priority: a confirmation wins over a simultaneous decline.
SUPPLIER_CONFIRMED = Channel("supplierConfirmed", str)
SUPPLIER_DECLINED = Channel("supplierDeclined", str)
BUYER_CANCELLED = Channel("buyerCancelled", str)


# dex:group group-id:answer group-label:"Answer"
# dex:explanation text:"Wait for a supplier answer, a buyer cancel, or the 48-hour deadline."
class AwaitSupplierAnswer(Step[str]):
    def wait_for(self, context: Context, purchase_order_number: str) -> Wait:
        return Wait.any_of(
            SUPPLIER_CONFIRMED.for_one(),
            SUPPLIER_DECLINED.for_one(),
            BUYER_CANCELLED.for_one(),
            Timer.by_duration(SUPPLIER_ANSWER_DEADLINE),
        )

    def execute(self, context: Context, purchase_order_number: str) -> StepDecision:
        if context.has_timer_fired():
            return go_to(CancelUnansweredOrder, purchase_order_number)
        if SUPPLIER_CONFIRMED.results(context):
            return go_to(HandToFulfilment, purchase_order_number)
        if SUPPLIER_DECLINED.results(context):
            return go_to(CloseDeclinedOrder, purchase_order_number)
        return go_to(CancelUnansweredOrder, purchase_order_number)


# dex:group group-id:close group-label:"Close"
# dex:explanation text:"Hand the confirmed purchase order to fulfilment, once per order."
class HandToFulfilment(Step[str]):
    def __init__(self, fulfilment: FulfilmentServiceClient) -> None:
        self.fulfilment = fulfilment

    def execute(self, context: Context, purchase_order_number: str) -> StepDecision:
        self.fulfilment.hand_over(purchase_order_number)
        return graceful_complete("confirmed")


# dex:group group-id:close group-label:"Close"
# dex:explanation text:"Close a purchase order that the supplier declined."
class CloseDeclinedOrder(Step[str]):
    def execute(self, context: Context, purchase_order_number: str) -> StepDecision:
        return graceful_complete("declined")


# dex:group group-id:close group-label:"Close"
# dex:explanation text:"Cancel a purchase order that the buyer cancelled or nobody answered in time."
class CancelUnansweredOrder(Step[str]):
    def execute(self, context: Context, purchase_order_number: str) -> StepDecision:
        return graceful_complete("cancelled")


class PurchaseOrderConfirmationFlow(Flow[str]):
    def __init__(self, fulfilment: FulfilmentServiceClient) -> None:
        self.await_supplier_answer = AwaitSupplierAnswer()
        self.hand_to_fulfilment = HandToFulfilment(fulfilment)
        self.close_declined_order = CloseDeclinedOrder()
        self.cancel_unanswered_order = CancelUnansweredOrder()

    def get_steps(self) -> StepList[str]:
        return StepList.start_step(self.await_supplier_answer).other_steps(
            self.hand_to_fulfilment, self.close_declined_order, self.cancel_unanswered_order
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(SUPPLIER_CONFIRMED, SUPPLIER_DECLINED, BUYER_CANCELLED)

    @rpc
    def confirm_purchase_order(self, context: Context, note: str) -> None:
        """Records that the supplier confirmed the purchase order."""
        SUPPLIER_CONFIRMED.publish(context, note)

    @rpc
    def decline_purchase_order(self, context: Context, note: str) -> None:
        """Records that the supplier declined the purchase order."""
        SUPPLIER_DECLINED.publish(context, note)

    @rpc
    def cancel_purchase_order(self, context: Context, reason: str) -> None:
        """Records that the buyer cancelled the purchase order."""
        BUYER_CANCELLED.publish(context, reason)
