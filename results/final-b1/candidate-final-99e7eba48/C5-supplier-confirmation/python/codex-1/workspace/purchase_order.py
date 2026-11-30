from dataclasses import dataclass
from datetime import timedelta

from dex import (Attribute, Channel, Context, Flow, PersistenceSchema, RPCResult,
                 Step, StepDecision, StepList, Timer, Wait, go_to,
                 graceful_complete, rpc)


@dataclass(frozen=True)
class PurchaseOrder:
    order_id: str
    supplier: str
    goods: str


@dataclass(frozen=True)
class Outcome:
    status: str
    note: str = ""
    reason: str = ""


CONFIRMATIONS = Channel("confirmations", str)
DECLINES = Channel("declines", str)
CANCELLATIONS = Channel("cancellations", str)
OUTCOME = Attribute("outcome", Outcome)


def fulfil_order(order: PurchaseOrder, idempotency_key: str) -> str:
    """Fixed-result stand-in for the fulfilment service."""
    return "accepted"


def close_order(order: PurchaseOrder, idempotency_key: str) -> str:
    """Fixed-result stand-in for closing an order in an external system."""
    return "closed"


# dex:group group-id:decision group-label:"Supplier decision"
# dex:explanation text:"Wait for a supplier answer, buyer cancellation, or the 48 hour deadline."
class AwaitSupplierAnswer(Step[PurchaseOrder]):
    def wait_for(self, context: Context, input: PurchaseOrder) -> Wait:
        return Wait.any_of(CONFIRMATIONS.for_one(), DECLINES.for_one(),
                           CANCELLATIONS.for_one(), Timer.by_duration(timedelta(hours=48)))

    def execute(self, context: Context, input: PurchaseOrder) -> StepDecision:
        if context.has_timer_fired():
            OUTCOME.set(context, Outcome("cancelled", reason="deadline"))
            return go_to(ClosePurchaseOrder, input)
        confirmed = CONFIRMATIONS.results(context)
        if confirmed:
            OUTCOME.set(context, Outcome("confirmed", note=confirmed[0]))
            return go_to(HandOffPurchaseOrder, input)
        declined = DECLINES.results(context)
        if declined:
            OUTCOME.set(context, Outcome("declined", note=declined[0]))
            return go_to(ClosePurchaseOrder, input)
        OUTCOME.set(context, Outcome("cancelled", reason="buyer"))
        return go_to(ClosePurchaseOrder, input)


# dex:group group-id:completion group-label:"Completion"
# dex:explanation text:"Hand the confirmed order to fulfilment."
class HandOffPurchaseOrder(Step[PurchaseOrder]):
    def execute(self, context: Context, input: PurchaseOrder) -> StepDecision:
        fulfil_order(input, context.flow_id)
        return graceful_complete(OUTCOME.get(context))


# dex:group group-id:completion group-label:"Completion"
# dex:explanation text:"Close a declined or cancelled order."
class ClosePurchaseOrder(Step[PurchaseOrder]):
    def execute(self, context: Context, input: PurchaseOrder) -> StepDecision:
        close_order(input, context.flow_id)
        return graceful_complete(OUTCOME.get(context))


class PurchaseOrderFlow(Flow[PurchaseOrder]):
    def __init__(self) -> None:
        self.await_answer = AwaitSupplierAnswer()
        self.handoff = HandOffPurchaseOrder()
        self.close_order = ClosePurchaseOrder()

    def get_steps(self) -> StepList[PurchaseOrder]:
        return StepList.start_step(self.await_answer).other_steps(self.handoff, self.close_order)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(CONFIRMATIONS, DECLINES, CANCELLATIONS, OUTCOME)

    @rpc
    def confirm_order(self, context: Context, note: str) -> RPCResult[bool]:
        if not note.strip() or len(note) > 500:
            return RPCResult(False)
        CONFIRMATIONS.publish(context, note)
        return RPCResult(True)

    @rpc
    def decline_order(self, context: Context, note: str) -> RPCResult[bool]:
        if not note.strip() or len(note) > 500:
            return RPCResult(False)
        DECLINES.publish(context, note)
        return RPCResult(True)

    @rpc
    def cancel_order(self, context: Context) -> RPCResult[bool]:
        CANCELLATIONS.publish(context, "buyer")
        return RPCResult(True)
