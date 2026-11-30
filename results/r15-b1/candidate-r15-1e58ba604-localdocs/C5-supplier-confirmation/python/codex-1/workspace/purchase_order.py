"""Durable purchase order decisions and fulfilment handoff."""

import asyncio
import hashlib
import json
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from math import ceil
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from dex import (
    AsyncContext,
    Attribute,
    Channel,
    Context,
    Flow,
    PersistenceSchema,
    RetryPolicy,
    RPCResult,
    Step,
    StepDecision,
    StepDurability,
    StepList,
    StepOptions,
    Timer,
    Wait,
    force_fail,
    go_to,
    graceful_complete,
    rpc,
)


REPLY_WINDOW = timedelta(hours=48)


@dataclass(frozen=True)
class Order:
    purchase_order_number: str


@dataclass(frozen=True)
class Decision:
    status: str = "waiting"
    note: str | None = None
    cancellation_reason: str | None = None


@dataclass(frozen=True)
class OrderAction:
    confirmation_note: str | None = None
    decline_note: str | None = None
    buyer_cancel: bool = False

    def decision(self) -> Decision:
        notes = (self.confirmation_note, self.decline_note)
        for note in notes:
            if note is not None and not 1 <= len(note.strip()) <= 500:
                raise ValueError("supplier note must contain 1 to 500 characters")
        if self.buyer_cancel and all(note is None for note in notes):
            return Decision("cancelled", cancellation_reason="buyer_cancelled")
        if not self.buyer_cancel:
            # Both notes in one submission are simultaneous.
            if self.confirmation_note is not None:
                return Decision("confirmed", self.confirmation_note.strip())
            if self.decline_note is not None:
                return Decision("declined", self.decline_note.strip())
        raise ValueError("submit a supplier answer or a buyer cancellation")


@dataclass(frozen=True)
class ActionResult:
    applied: bool
    decision: Decision


@dataclass(frozen=True)
class OrderState:
    purchase_order_number: str
    decision: Decision
    fulfilment_number: str | None = None


DECISION = Attribute("decision", Decision)
FULFILMENT_NUMBER = Attribute("fulfilment-number", str)
DECISION_RECORDED = Channel("decision-recorded", bool)
EXPIRED = Decision("cancelled", cancellation_reason="response_deadline_expired")


def request_fulfilment(services_url: str, number: str) -> str:
    key = hashlib.sha256(number.encode("utf-8")).hexdigest()
    request = Request(
        f"{services_url}/fulfilment/purchase-orders",
        data=json.dumps({"purchase_order_number": number}).encode("utf-8"),
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json",
            "Idempotency-Key": f"purchase-order-{key}",
        },
        method="POST",
    )
    with urlopen(request, timeout=10) as response:
        result = json.load(response)

    if not isinstance(result, dict):
        raise ValueError("invalid fulfilment response")
    fulfilment_number = result.get("fulfilment_number")
    if (
        result.get("purchase_order_number") != number
        or not isinstance(fulfilment_number, str)
        or not fulfilment_number
    ):
        raise ValueError("invalid fulfilment response")
    return fulfilment_number


# dex:group group-id:decision group-label:"Supplier decision"
# dex:explanation text:"Wait for a supplier answer, buyer cancellation, or the 48-hour deadline."
class AwaitDecision(Step[Order]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            wait_for_durability=StepDurability.SYNC,
            execute_durability=StepDurability.SYNC,
            execute_lock_attributes=(DECISION.lock(),),
        )

    def wait_for(self, context: Context, input: Order) -> Wait:
        deadline = context.flow_started_at + REPLY_WINDOW
        seconds = max(0, ceil((deadline - datetime.now(UTC)).total_seconds()))
        return Wait.any_of(
            DECISION_RECORDED.for_one(),
            Timer.by_duration(timedelta(seconds=seconds), condition_id="reply-deadline"),
        )

    def execute(self, context: Context, input: Order) -> StepDecision:
        decision = DECISION.get(context) or Decision()
        if decision.status == "waiting":
            if not context.has_timer_fired():
                raise RuntimeError("decision wake-up without a recorded decision")
            decision = EXPIRED
            DECISION.set(context, decision)

        if decision.status == "confirmed":
            return go_to(HandOffToFulfilment, input)
        return graceful_complete(OrderState(input.purchase_order_number, decision))


# dex:group group-id:fulfilment group-label:"Fulfilment"
# dex:explanation text:"Send the confirmed purchase order to fulfilment and store its reference."
class HandOffToFulfilment(Step[Order]):
    def __init__(self, services_url: str) -> None:
        self.services_url = services_url.rstrip("/")

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_durability=StepDurability.SYNC,
            execute_method_timeout=timedelta(seconds=20),
            execute_retry=RetryPolicy(maximum_attempts=5),
        )

    async def execute(self, context: AsyncContext, input: Order) -> StepDecision:
        decision = DECISION.get(context)
        if decision is None or decision.status != "confirmed":
            return force_fail("Fulfilment requires a confirmed purchase order")

        number = input.purchase_order_number
        try:
            fulfilment_number = await asyncio.to_thread(
                request_fulfilment, self.services_url, number
            )
        except HTTPError as error:
            code = error.code
            error.close()
            if 400 <= code < 500 and code not in (408, 429):
                return force_fail(f"Fulfilment rejected the purchase order (HTTP {code})")
            raise

        FULFILMENT_NUMBER.set(context, fulfilment_number)
        return graceful_complete(OrderState(number, decision, fulfilment_number))


class PurchaseOrderFlow(Flow[Order]):
    def __init__(self, services_url: str) -> None:
        self.await_decision = AwaitDecision()
        self.hand_off = HandOffToFulfilment(services_url)

    def get_steps(self) -> StepList[Order]:
        return StepList.start_step(self.await_decision).other_steps(self.hand_off)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(DECISION, FULFILMENT_NUMBER, DECISION_RECORDED)

    @rpc(lock_attributes=(DECISION.lock(),))
    def submit_action(self, context: Context, input: OrderAction) -> RPCResult[ActionResult]:
        current = DECISION.get(context) or Decision()
        if current.status != "waiting":
            return RPCResult(ActionResult(False, current))

        if datetime.now(UTC) >= context.flow_started_at + REPLY_WINDOW:
            DECISION.set(context, EXPIRED)
            DECISION_RECORDED.publish(context, True)
            return RPCResult(ActionResult(False, EXPIRED))

        decision = input.decision()
        DECISION.set(context, decision)
        DECISION_RECORDED.publish(context, True)
        return RPCResult(ActionResult(True, decision))
