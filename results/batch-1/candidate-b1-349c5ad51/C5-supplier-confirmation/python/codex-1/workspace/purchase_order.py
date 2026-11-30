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


OUTCOME = Attribute("outcome", Outcome)
CONFIRMATIONS = Channel("confirmations", str)
DECLINES = Channel("declines", str)
CANCELLATIONS = Channel("buyer-cancellations", str)


def fulfil_order(order: PurchaseOrder, idempotency_key: str) -> str:
    """Fixed-result stand-in for an idempotent fulfilment service."""
    return "accepted"


def close_order(order: PurchaseOrder, idempotency_key: str) -> str:
    """Fixed-result stand-in for the order closing service."""
    return "closed"


# dex:group group-id:decision group-label:"Supplier response"
# dex:explanation text:"Wait for an answer, buyer cancellation, or the deadline."
class AwaitResponse(Step[PurchaseOrder]):
    def wait_for(self, context: Context, input: PurchaseOrder) -> Wait:
        return Wait.any_of(CONFIRMATIONS.for_one(), DECLINES.for_one(),
                           CANCELLATIONS.for_one(), Timer.by_duration(timedelta(hours=48)))

    def execute(self, context: Context, input: PurchaseOrder) -> StepDecision:
        if context.has_timer_fired():
            OUTCOME.set(context, Outcome("cancelled", reason="deadline"))
            return go_to(CloseOrder, input)
        confirmations = CONFIRMATIONS.results(context)
        if confirmations:
            OUTCOME.set(context, Outcome("confirmed", note=confirmations[0]))
            return go_to(FulfilOrder, input)
        declines = DECLINES.results(context)
        if declines:
            OUTCOME.set(context, Outcome("declined", note=declines[0]))
            return go_to(CloseOrder, input)
        cancellations = CANCELLATIONS.results(context)
        if cancellations:
            OUTCOME.set(context, Outcome("cancelled", reason="buyer"))
            return go_to(CloseOrder, input)
        raise RuntimeError("Response wait completed without a winning condition")


# dex:group group-id:fulfil group-label:"Fulfil"
# dex:explanation text:"Hand a confirmed order to fulfilment."
class FulfilOrder(Step[PurchaseOrder]):
    def execute(self, context: Context, input: PurchaseOrder) -> StepDecision:
        fulfil_order(input, f"{context.flow_id}:fulfil")
        return graceful_complete(OUTCOME.get(context))


# dex:group group-id:close group-label:"Close"
# dex:explanation text:"Close a declined or cancelled order."
class CloseOrder(Step[PurchaseOrder]):
    def execute(self, context: Context, input: PurchaseOrder) -> StepDecision:
        close_order(input, f"{context.flow_id}:close")
        return graceful_complete(OUTCOME.get(context))


class PurchaseOrderFlow(Flow[PurchaseOrder]):
    def __init__(self) -> None:
        self.await_response = AwaitResponse()
        self.fulfil_order = FulfilOrder()
        self.close_order = CloseOrder()

    def get_steps(self) -> StepList[PurchaseOrder]:
        return StepList.start_step(self.await_response).other_steps(self.fulfil_order, self.close_order)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(OUTCOME, CONFIRMATIONS, DECLINES, CANCELLATIONS)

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
    def cancel_order(self, context: Context) -> None:
        CANCELLATIONS.publish(context, "buyer")
