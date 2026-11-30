"""Dex process for a placed purchase order and its supplier decision."""

import asyncio
import json
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from hashlib import sha256
from math import ceil
from time import time_ns
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from dex import (
    AsyncContext,
    Attribute,
    Channel,
    Context,
    Flow,
    PersistenceSchema,
    RPCResult,
    RetryPolicy,
    Step,
    StepDecision,
    StepDurability,
    StepList,
    StepOptions,
    Timer,
    Wait,
    go_to,
    graceful_complete,
    rpc,
)

from order_archive import OrderArchive

RESPONSE_WINDOW = timedelta(hours=48)
ADMISSION_INTERVAL_NS = 100_000_000


@dataclass(frozen=True)
class Order:
    purchase_order_number: str


@dataclass(frozen=True)
class Decision:
    status: str = "waiting"
    note: str | None = None
    reason: str | None = None


@dataclass(frozen=True)
class Decline:
    interval: int
    note: str


@dataclass(frozen=True)
class SupplierReply:
    note: str


@dataclass(frozen=True)
class ActionReceipt:
    recorded: bool
    message: str


@dataclass(frozen=True)
class Fulfilment:
    number: str | None = None
    error: str | None = None


DECISION = Attribute("decision", Decision)
DECLINE = Attribute("pending-decline", Decline)
FULFILMENT = Attribute("fulfilment", Fulfilment)
DECISION_CHANGED = Channel("decision-changed", type(None))


def response_deadline(context: Context) -> datetime:
    return context.flow_started_at + RESPONSE_WINDOW


def decision(context: Context) -> Decision:
    return DECISION.get(context) or Decision()


def order_view(order: Order, outcome: Decision, fulfilment: Fulfilment | None) -> dict:
    return {
        "purchase_order_number": order.purchase_order_number,
        "status": outcome.status,
        "note": outcome.note,
        "reason": outcome.reason,
        "fulfilment_number": fulfilment.number if fulfilment else None,
        "fulfilment_error": fulfilment.error if fulfilment else None,
    }


def supplier_note(note: str) -> str:
    note = note.strip()
    if not 1 <= len(note) <= 500:
        raise ValueError("The supplier note must contain 1 to 500 characters.")
    return note


# dex:group group-id:decision group-label:"Supplier decision"
# dex:explanation text:"Wait for a supplier reply, buyer cancellation, or the 48-hour deadline."
class AwaitSupplier(Step[Order]):
    def wait_for(self, context: Context, input: Order) -> Wait:
        remaining = response_deadline(context) - datetime.now(timezone.utc)
        delay = timedelta(seconds=max(0, ceil(remaining.total_seconds())))
        return Wait.any_of(
            DECISION_CHANGED.for_one(),
            Timer.by_duration(delay, condition_id="supplier-deadline"),
        )

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_lock_attributes=(DECISION.lock(),),
            execute_durability=StepDurability.SYNC,
        )

    def execute(self, context: Context, input: Order) -> StepDecision:
        outcome = decision(context)
        if outcome.status == "confirmed":
            return go_to(HandOffToFulfilment, input)
        if outcome.status == "cancelled":
            return go_to(ArchiveOrder, input)
        if DECLINE.get(context) is not None:
            return go_to(SettleDecline, input)
        if not context.has_timer_fired():
            raise RuntimeError("The decision wait woke without a recorded action or deadline.")
        DECISION.set(context, Decision("cancelled", reason="supplier_timeout"))
        return go_to(ArchiveOrder, input)


# dex:group group-id:decision group-label:"Supplier decision"
# dex:explanation text:"Resolve a decline after allowing a confirmation from the same admission interval."
class SettleDecline(Step[Order]):
    def wait_for(self, context: Context, input: Order) -> Wait:
        decline = DECLINE.get(context)
        if decline is not None and time_ns() // ADMISSION_INTERVAL_NS > decline.interval:
            return Wait.skip_immediately()
        # Dex Timers use whole seconds. The RPC enforces the admission interval.
        return Wait.any_of(
            DECISION_CHANGED.for_one(),
            Timer.by_duration(timedelta(seconds=1)),
        )

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_lock_attributes=(DECISION.lock(),),
            execute_durability=StepDurability.SYNC,
        )

    def execute(self, context: Context, input: Order) -> StepDecision:
        if decision(context).status == "confirmed":
            return go_to(HandOffToFulfilment, input)
        decline = DECLINE.get(context)
        if decline is None:
            raise RuntimeError("A decline must be recorded before it can be settled.")
        DECISION.set(context, Decision("declined", note=decline.note, reason="supplier_decline"))
        return go_to(ArchiveOrder, input)


def submit_to_fulfilment(base_url: str, number: str) -> Fulfilment:
    request = Request(
        f"{base_url}/fulfilment/purchase-orders",
        data=json.dumps({"purchase_order_number": number}).encode(),
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json",
            "Idempotency-Key": f"purchase-order-{sha256(number.encode()).hexdigest()}-fulfilment",
        },
        method="POST",
    )
    try:
        with urlopen(request, timeout=10) as response:
            result = json.load(response)
    except HTTPError as error:
        error.close()
        if 400 <= error.code < 500 and error.code not in (408, 429):
            return Fulfilment(error=f"Fulfilment rejected the request with HTTP {error.code}.")
        raise
    fulfilment_number = result.get("fulfilment_number")
    if result.get("purchase_order_number") != number or not (
        isinstance(fulfilment_number, str) and fulfilment_number.strip()
    ):
        raise ValueError("Fulfilment returned an invalid receipt.")
    return Fulfilment(number=fulfilment_number)


# dex:group group-id:fulfilment group-label:"Fulfilment"
# dex:explanation text:"Hand the confirmed order to fulfilment and save the receipt."
class HandOffToFulfilment(Step[Order]):
    def __init__(self, base_url: str) -> None:
        self.base_url = base_url

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=30),
            execute_durability=StepDurability.SYNC,
            execute_retry=RetryPolicy(
                maximum_interval=timedelta(minutes=1),
                total_duration=timedelta(hours=4),
            ),
        ).on_execute_failure_proceed_to(ArchiveOrder)

    async def execute(self, context: AsyncContext, input: Order) -> StepDecision:
        receipt = await asyncio.to_thread(
            submit_to_fulfilment, self.base_url, input.purchase_order_number
        )
        FULFILMENT.set(context, receipt)
        return go_to(ArchiveOrder, input)


# dex:group group-id:close group-label:"Close order"
# dex:explanation text:"Retain the final order outcome and close its Dex run."
class ArchiveOrder(Step[Order]):
    def __init__(self, archive: OrderArchive) -> None:
        self.archive = archive

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_durability=StepDurability.SYNC)

    async def execute(self, context: AsyncContext, input: Order) -> StepDecision:
        receipt = FULFILMENT.get(context)
        if context.recovery_error is not None:
            receipt = Fulfilment(error="Fulfilment could not be verified after retries.")
            FULFILMENT.set(context, receipt)
        outcome = decision(context)
        view = order_view(input, outcome, receipt)
        await asyncio.to_thread(self.archive.record, input.purchase_order_number, view)
        return graceful_complete(view)


class PurchaseOrderFlow(Flow[Order]):
    def __init__(self, base_url: str, archive: OrderArchive) -> None:
        self.await_supplier = AwaitSupplier()
        self.settle_decline = SettleDecline()
        self.fulfil = HandOffToFulfilment(base_url)
        self.archive = ArchiveOrder(archive)

    def get_steps(self) -> StepList[Order]:
        return StepList.start_step(self.await_supplier).other_steps(
            self.settle_decline, self.fulfil, self.archive
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(DECISION, DECLINE, FULFILMENT, DECISION_CHANGED)

    def action_window(self, context: Context, now_ns: int) -> ActionReceipt | None:
        if decision(context).status != "waiting":
            return ActionReceipt(False, "The purchase order already has a final outcome.")
        if now_ns >= int(response_deadline(context).timestamp()) * 1_000_000_000:
            return ActionReceipt(False, "The supplier response deadline has passed.")
        return None

    @rpc(lock_attributes=(DECISION.lock(),))
    def confirm_order(self, context: Context, reply: SupplierReply) -> RPCResult[ActionReceipt]:
        now_ns = time_ns()
        closed = self.action_window(context, now_ns)
        if closed is not None:
            return RPCResult(closed)
        decline = DECLINE.get(context)
        if decline is not None and decline.interval != now_ns // ADMISSION_INTERVAL_NS:
            return RPCResult(ActionReceipt(False, "A supplier decline arrived earlier."))
        note = supplier_note(reply.note)
        DECISION.set(context, Decision("confirmed", note=note, reason="supplier_confirmation"))
        DECISION_CHANGED.publish(context, None)
        return RPCResult(ActionReceipt(True, "Confirmation recorded."))

    @rpc(lock_attributes=(DECISION.lock(),))
    def decline_order(self, context: Context, reply: SupplierReply) -> RPCResult[ActionReceipt]:
        now_ns = time_ns()
        closed = self.action_window(context, now_ns)
        if closed is not None:
            return RPCResult(closed)
        if DECLINE.get(context) is not None:
            return RPCResult(ActionReceipt(False, "A supplier decline is already recorded."))
        DECLINE.set(context, Decline(now_ns // ADMISSION_INTERVAL_NS, supplier_note(reply.note)))
        DECISION_CHANGED.publish(context, None)
        return RPCResult(ActionReceipt(True, "Decline received. Read the order for the outcome."))

    @rpc(lock_attributes=(DECISION.lock(),))
    def cancel_order(self, context: Context) -> RPCResult[ActionReceipt]:
        closed = self.action_window(context, time_ns())
        if closed is not None:
            return RPCResult(closed)
        if DECLINE.get(context) is not None:
            return RPCResult(ActionReceipt(False, "The supplier has already answered."))
        DECISION.set(context, Decision("cancelled", reason="buyer_cancellation"))
        DECISION_CHANGED.publish(context, None)
        return RPCResult(ActionReceipt(True, "Purchase order cancelled."))
