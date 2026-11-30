"""PurchaseOrderFlow: one Flow per purchase order; Flow ID == purchase order number."""
from dataclasses import dataclass
from datetime import timedelta

import httpx

from dex import (
    AsyncContext, Attribute, Channel, Context, Flow, PersistenceSchema, RetryPolicy,
    RPCResult, Step, StepDecision, StepList, StepOptions, Timer, Wait,
    go_to, graceful_complete, rpc,
)

ANSWER_WINDOW_SECONDS = 48 * 3600

CONFIRMED, DECLINED, CANCELLED = "confirmed", "declined", "cancelled"


@dataclass(frozen=True)
class PurchaseOrderRequest:
    purchase_order_number: str
    fulfilment_url: str
    # Business rule is 48h; overridable per run only so tests can shorten it.
    answer_window_seconds: int = ANSWER_WINDOW_SECONDS


@dataclass(frozen=True)
class Answer:
    note: str = ""


@dataclass(frozen=True)
class Decision:
    outcome: str
    note: str
    reason: str  # supplier | buyer | timeout


@dataclass(frozen=True)
class AnswerReply:
    accepted: bool
    outcome: str  # final outcome if already decided, else "" (pending)


# Durable state
OUTCOME = Attribute("outcome", str)          # "" while waiting, then confirmed|declined|cancelled
OUTCOME_NOTE = Attribute("outcome-note", str)
OUTCOME_REASON = Attribute("outcome-reason", str)
FULFILMENT_NUMBER = Attribute("fulfilment-number", str)
FULFILMENT_STATUS = Attribute("fulfilment-status", str)  # "", handed-over, failed
ANSWER_WINDOW_CLOSED = Attribute("answer-window-closed", bool)

CONFIRMATIONS = Channel("confirmations", Answer)
DECLINES = Channel("declines", Answer)
BUYER_CANCELS = Channel("buyer-cancels", Answer)


# dex:group group-id:answer group-label:"Supplier answer"
# dex:explanation text:"Wait for confirmation, decline, buyer cancel or the 48h deadline; first one decides."
class AwaitSupplierAnswer(Step[PurchaseOrderRequest]):
    def wait_for(self, context: Context, input: PurchaseOrderRequest) -> Wait:
        # Declaration order breaks ties inside one check: confirmation first.
        return Wait.any_of(
            CONFIRMATIONS.for_one(),
            DECLINES.for_one(),
            BUYER_CANCELS.for_one(),
            Timer.by_duration(timedelta(seconds=input.answer_window_seconds)),
        )

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_lock_attributes=(ANSWER_WINDOW_CLOSED.lock(),),
            execute_load_channels=(CONFIRMATIONS, DECLINES, BUYER_CANCELS),
            execute_retry=RetryPolicy(maximum_attempts=5, total_duration=timedelta(minutes=5)),
            execute_method_timeout=timedelta(seconds=30),
        )

    def execute(self, context: Context, input: PurchaseOrderRequest) -> StepDecision:
        # No external calls here: answer RPCs fail fast while this lock is held.
        ANSWER_WINDOW_CLOSED.set(context, True)
        if context.has_timer_fired():
            # An answer admitted before we took the lock still counts, by priority.
            if CONFIRMATIONS.size(context) > 0:
                decision = Decision(CONFIRMED, "", "supplier")
            elif DECLINES.size(context) > 0:
                decision = Decision(DECLINED, "", "supplier")
            elif BUYER_CANCELS.size(context) > 0:
                decision = Decision(CANCELLED, "", "buyer")
            else:
                decision = Decision(CANCELLED, "No supplier answer within the answer window", "timeout")
        elif CONFIRMATIONS.results(context):
            decision = Decision(CONFIRMED, CONFIRMATIONS.results(context)[0].note, "supplier")
        elif DECLINES.results(context):
            decision = Decision(DECLINED, DECLINES.results(context)[0].note, "supplier")
        else:
            decision = Decision(CANCELLED, BUYER_CANCELS.results(context)[0].note, "buyer")
        OUTCOME.set(context, decision.outcome)
        OUTCOME_NOTE.set(context, decision.note)
        OUTCOME_REASON.set(context, decision.reason)
        if decision.outcome == CONFIRMED:
            return go_to(HandOverToFulfilment, input)
        return go_to(ClosePurchaseOrder, decision)


# dex:group group-id:fulfilment group-label:"Fulfilment"
# dex:explanation text:"Hand the confirmed purchase order to the fulfilment service."
class HandOverToFulfilment(Step[PurchaseOrderRequest]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=30),
            heartbeat_timeout=timedelta(seconds=60),
            execute_retry=RetryPolicy(
                initial_interval=timedelta(seconds=1), backoff_coefficient=2.0,
                maximum_interval=timedelta(seconds=30), maximum_attempts=10,
                total_duration=timedelta(minutes=30),
            ),
        ).on_execute_failure_proceed_to(FulfilmentHandOverFailed)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: PurchaseOrderRequest
    ) -> StepDecision:
        # The PO number is the stable key of this effect across retries.
        async with httpx.AsyncClient(timeout=20) as http:
            resp = await http.post(
                f"{input.fulfilment_url}/fulfilment/purchase-orders",
                json={"purchase_order_number": input.purchase_order_number},
            )
            resp.raise_for_status()
            number = resp.json()["fulfilment_number"]
        FULFILMENT_NUMBER.set(context, number)
        FULFILMENT_STATUS.set(context, "handed-over")
        return graceful_complete(Decision(CONFIRMED, "", "supplier"))


# dex:group group-id:fulfilment group-label:"Fulfilment"
# dex:explanation text:"Record that fulfilment hand-over failed after all retries; the order stays confirmed."
class FulfilmentHandOverFailed(Step[PurchaseOrderRequest]):
    def execute(self, context: Context, input: PurchaseOrderRequest) -> StepDecision:
        FULFILMENT_STATUS.set(context, "failed")
        return graceful_complete(Decision(CONFIRMED, "", "supplier"))


# dex:group group-id:close group-label:"Close"
# dex:explanation text:"Close a declined or cancelled purchase order."
class ClosePurchaseOrder(Step[Decision]):
    def execute(self, context: Context, input: Decision) -> StepDecision:
        return graceful_complete(input)


class PurchaseOrderFlow(Flow[PurchaseOrderRequest]):
    def __init__(self) -> None:
        self.await_supplier_answer = AwaitSupplierAnswer()
        self.hand_over = HandOverToFulfilment()
        self.hand_over_failed = FulfilmentHandOverFailed()
        self.close = ClosePurchaseOrder()

    def get_steps(self) -> StepList[PurchaseOrderRequest]:
        return StepList.start_step(self.await_supplier_answer).other_steps(
            self.hand_over, self.hand_over_failed, self.close
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            OUTCOME, OUTCOME_NOTE, OUTCOME_REASON, FULFILMENT_NUMBER, FULFILMENT_STATUS,
            ANSWER_WINDOW_CLOSED, CONFIRMATIONS, DECLINES, BUYER_CANCELS,
        )

    def _admit(self, context: Context, channel: Channel[Answer], answer: Answer) -> RPCResult[AnswerReply]:
        # Shares the window lock with the deciding Execute, so a caller is told
        # "accepted" only if the answer can still count. It does NOT close the
        # window: a simultaneous confirm and decline are both queued and the
        # wait's declaration order lets the confirmation win.
        if ANSWER_WINDOW_CLOSED.get(context):
            return RPCResult(AnswerReply(False, OUTCOME.get(context)))
        channel.publish(context, answer)
        return RPCResult(AnswerReply(True, ""))

    @rpc(timeout=timedelta(seconds=10), is_transactional=True, lock_attributes=[ANSWER_WINDOW_CLOSED.lock()])
    def confirm_purchase_order(self, context: Context, answer: Answer) -> RPCResult[AnswerReply]:
        return self._admit(context, CONFIRMATIONS, answer)

    @rpc(timeout=timedelta(seconds=10), is_transactional=True, lock_attributes=[ANSWER_WINDOW_CLOSED.lock()])
    def decline_purchase_order(self, context: Context, answer: Answer) -> RPCResult[AnswerReply]:
        return self._admit(context, DECLINES, answer)

    @rpc(timeout=timedelta(seconds=10), is_transactional=True, lock_attributes=[ANSWER_WINDOW_CLOSED.lock()])
    def cancel_purchase_order(self, context: Context, answer: Answer) -> RPCResult[AnswerReply]:
        return self._admit(context, BUYER_CANCELS, answer)
