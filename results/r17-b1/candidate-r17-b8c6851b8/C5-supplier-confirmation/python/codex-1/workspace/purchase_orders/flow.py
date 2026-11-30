import hashlib
import json
from dataclasses import dataclass, replace
from datetime import UTC, datetime, timedelta
from math import ceil
from urllib.request import Request, urlopen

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
ADMISSION_SECOND = timedelta(seconds=1)
ACTION_LOCK_WAIT = timedelta(seconds=2)
NOTE_LIMIT = 500


@dataclass(frozen=True)
class OrderState:
    purchase_order_number: str
    status: str = "waiting"
    supplier_note: str | None = None
    cancellation_reason: str | None = None
    fulfilment_status: str | None = None
    fulfilment_number: str | None = None


@dataclass(frozen=True)
class SupplierReply:
    status: str
    note: str
    admission_second: int


@dataclass(frozen=True)
class ActionResult:
    recorded: bool
    order: OrderState


ORDER = Attribute("order", OrderState)
FIRST_REPLY = Attribute("first-reply", SupplierReply, writes_require_lock=ORDER)
ORDER_CHANGED = Channel("order-changed", type(None))


def read_order(context: Context) -> OrderState:
    order = ORDER.get(context)
    if order is None:
        raise RuntimeError("Purchase order state was not initialized")
    return order


def deadline(context: Context) -> datetime:
    return context.flow_started_at + REPLY_WINDOW


def seconds_until(target: datetime) -> timedelta:
    # Dex Timers accept whole seconds. Round up so normal expiration cannot fire early.
    seconds = ceil((target - datetime.now(UTC)).total_seconds())
    return timedelta(seconds=max(0, seconds))


def cancel_order(context: Context, order: OrderState, reason: str) -> OrderState:
    cancelled = replace(order, status="cancelled", cancellation_reason=reason)
    ORDER.set(context, cancelled)
    return cancelled


# dex:group group-id:decision group-label:"Purchase order decision"
# dex:explanation text:"Wait for a supplier reply, buyer cancellation, or the answer deadline."
class AwaitSupplier(Step[str]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(ORDER.lock(),))

    def wait_for(self, context: Context, input: str) -> Wait:
        return Wait.any_of(
            ORDER_CHANGED.for_one(),
            Timer.by_duration(seconds_until(deadline(context)), condition_id="reply-deadline"),
        )

    def execute(self, context: Context, input: str) -> StepDecision:
        order = read_order(context)
        if order.status == "cancelled":
            return graceful_complete(order)
        # A reply admitted before the cutoff can be present even if the Timer won.
        if FIRST_REPLY.get(context) is not None:
            return go_to(DecideSupplierReply, input)
        if context.has_timer_fired():
            order = cancel_order(context, order, "supplier_timeout")
            return graceful_complete(order)
        raise RuntimeError("Order woke without a reply, cancellation, or deadline")


# dex:group group-id:decision group-label:"Purchase order decision"
# dex:explanation text:"Commit the first supplier reply, with confirmation winning a tie."
class DecideSupplierReply(Step[str]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(ORDER.lock(),))

    def wait_for(self, context: Context, input: str) -> Wait:
        reply = FIRST_REPLY.get(context)
        if reply is None:
            raise RuntimeError("Supplier arbitration started without a reply")
        end_of_second = context.flow_started_at + (reply.admission_second + 1) * ADMISSION_SECOND
        delay = seconds_until(end_of_second)
        if delay:
            return Wait.until(Timer.by_duration(delay))
        return Wait.skip_immediately()

    def execute(self, context: Context, input: str) -> StepDecision:
        order = read_order(context)
        reply = FIRST_REPLY.get(context)
        if reply is None:
            raise RuntimeError("Supplier arbitration lost its reply")
        order = replace(order, status=reply.status, supplier_note=reply.note)
        if reply.status == "confirmed":
            ORDER.set(context, replace(order, fulfilment_status="pending"))
            return go_to(HandOffToFulfilment, input)
        ORDER.set(context, order)
        return graceful_complete(order)


# dex:group group-id:fulfilment group-label:"Fulfilment"
# dex:explanation text:"Send the confirmed purchase order to fulfilment and store the fulfilment number."
class HandOffToFulfilment(Step[str]):
    def __init__(self, services_url: str | None) -> None:
        self.services_url = services_url

    def get_step_options(self) -> StepOptions:
        # The provider contract supplies no deduplication or lookup guarantee.
        return StepOptions(
            execute_durability=StepDurability.SYNC,
            execute_method_timeout=timedelta(seconds=20),
            execute_retry=RetryPolicy(maximum_attempts=1),
        ).on_execute_failure_proceed_to(RecordHandoffFailure)

    def execute(self, context: Context, input: str) -> StepDecision:
        order = read_order(context)
        key = hashlib.sha256(input.encode()).hexdigest()
        request = Request(
            f"{self.services_url}/fulfilment/purchase-orders",
            data=json.dumps({"purchase_order_number": input}).encode(),
            headers={
                "Content-Type": "application/json",
                "Accept": "application/json",
                "Idempotency-Key": f"purchase-order-{key}",
            },
            method="POST",
        )
        with urlopen(request, timeout=10) as response:
            result = json.load(response)
        number = result.get("fulfilment_number")
        if (
            result.get("purchase_order_number") != input
            or not isinstance(number, str)
            or not number
        ):
            raise ValueError("Fulfilment response did not identify this purchase order")
        order = replace(order, fulfilment_status="handed_off", fulfilment_number=number)
        ORDER.set(context, order)
        return graceful_complete(order)


# dex:group group-id:fulfilment group-label:"Fulfilment"
# dex:explanation text:"Keep the order confirmed and record a handoff that could not be verified."
class RecordHandoffFailure(Step[str]):
    def execute(self, context: Context, input: str) -> StepDecision:
        order = read_order(context)
        ORDER.set(context, replace(order, fulfilment_status="needs_reconciliation"))
        return force_fail("Fulfilment handoff could not be verified")


class PurchaseOrderFlow(Flow[str]):
    def __init__(self, services_url: str | None = None) -> None:
        self.await_supplier = AwaitSupplier()
        self.decide_supplier_reply = DecideSupplierReply()
        self.handoff = HandOffToFulfilment(services_url)
        self.record_handoff_failure = RecordHandoffFailure()

    def get_steps(self) -> StepList[str]:
        return StepList.start_step(self.await_supplier).other_steps(
            self.decide_supplier_reply, self.handoff, self.record_handoff_failure
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(ORDER, FIRST_REPLY, ORDER_CHANGED)

    @rpc(lock_attributes=(ORDER.lock(),), lock_wait=ACTION_LOCK_WAIT)
    def confirm(self, context: Context, note: str) -> RPCResult[ActionResult]:
        return self.record_reply(context, "confirmed", note)

    @rpc(lock_attributes=(ORDER.lock(),), lock_wait=ACTION_LOCK_WAIT)
    def decline(self, context: Context, note: str) -> RPCResult[ActionResult]:
        return self.record_reply(context, "declined", note)

    def record_reply(self, context: Context, status: str, note: str) -> RPCResult[ActionResult]:
        note = note.strip()
        if not 1 <= len(note) <= NOTE_LIMIT:
            raise ValueError(f"Supplier note must contain 1 to {NOTE_LIMIT} characters")

        order = read_order(context)
        now = datetime.now(UTC)
        if order.status not in {"waiting", "deciding"} or now >= deadline(context):
            return RPCResult(ActionResult(False, order))

        second = (now - context.flow_started_at) // ADMISSION_SECOND
        first = FIRST_REPLY.get(context)
        if first is None:
            order = replace(order, status="deciding")
            ORDER.set(context, order)
            FIRST_REPLY.set(context, SupplierReply(status, note, second))
            ORDER_CHANGED.publish(context, None)
        elif second == first.admission_second and first.status == "declined" and status == "confirmed":
            FIRST_REPLY.set(context, SupplierReply(status, note, second))
        else:
            return RPCResult(ActionResult(False, order))
        return RPCResult(ActionResult(True, order))

    @rpc(lock_attributes=(ORDER.lock(),), lock_wait=ACTION_LOCK_WAIT)
    def cancel(self, context: Context) -> RPCResult[ActionResult]:
        order = read_order(context)
        if (
            order.status != "waiting"
            or datetime.now(UTC) >= deadline(context)
        ):
            return RPCResult(ActionResult(False, order))

        order = cancel_order(context, order, "buyer_cancelled")
        ORDER_CHANGED.publish(context, None)
        return RPCResult(ActionResult(True, order))
