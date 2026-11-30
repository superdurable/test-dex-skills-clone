"""Durable Dex workflow for moving one product between warehouses."""

from collections.abc import Generator
from dataclasses import dataclass, replace
from datetime import timedelta
from urllib.parse import quote

from dex import (
    Attribute,
    Context,
    Flow,
    PersistenceSchema,
    RetryPolicy,
    Step,
    StepDecision,
    StepDurability,
    StepList,
    StepOptions,
    StepOutput,
    Timer,
    Wait,
    force_fail,
    go_to,
    graceful_complete,
    heartbeat,
)

from warehouse import HTTP_TIMEOUT_SECONDS, Warehouse, WarehouseError

FORWARD_BUDGET = timedelta(hours=1)
REVERSAL_BUDGET = timedelta(days=1)
SETTLE_DELAY = timedelta(seconds=HTTP_TIMEOUT_SECONDS)
MUTATIONS = ("dispatch_note", "remove_stock", "arrival_note", "add_stock")


@dataclass(frozen=True)
class TransferRequest:
    source: str
    destination: str
    product: str
    quantity: int
    note: str | None = None

    def __post_init__(self) -> None:
        for name, value in (
            ("source", self.source), ("destination", self.destination), ("product", self.product)
        ):
            if not isinstance(value, str) or not value.strip():
                raise ValueError(f"{name} must be a nonempty string")
        if self.source == self.destination:
            raise ValueError("source and destination must differ")
        if type(self.quantity) is not int or self.quantity <= 0:
            raise ValueError("quantity must be a positive integer")
        if self.note is not None and not isinstance(self.note, str):
            raise ValueError("note must be a string")


@dataclass(frozen=True)
class TransferState:
    status: str = "in_progress"
    phase: str = "check_stock"
    failed_stage: str | None = None
    failure: str | None = None
    reversal: str | None = None
    reversal_error: str | None = None


REQUEST = Attribute("transfer-request", TransferRequest)
STATE = Attribute("transfer-state", TransferState)


def _retry_options(budget: timedelta, method_seconds: int) -> StepOptions:
    return StepOptions(
        execute_retry=RetryPolicy(total_duration=budget, maximum_interval=timedelta(seconds=30)),
        execute_method_timeout=timedelta(seconds=method_seconds),
        execute_durability=StepDurability.SYNC,
    )


def _reference(context: Context, stage: str) -> str:
    # The controller makes the Flow ID the globally unique business transfer ID.
    return f"warehouse-transfer:{quote(context.flow_id, safe='')}:{stage}"


def _state(context: Context) -> TransferState:
    return STATE.get(context) or TransferState()


def _write_effect(
    warehouse: Warehouse,
    context: Context,
    request: TransferRequest,
    stage: str,
    location: str,
    *,
    note_type: str | None = None,
) -> None:
    if context.is_cancellation_requested():
        raise WarehouseError("The Dex attempt ended before sending the warehouse request")
    body = {
        "reference": _reference(context, stage),
        "transfer_id": context.flow_id,
        "warehouse": location,
        "product": request.product,
        "quantity": request.quantity,
    }
    if note_type is not None:
        body["note_type"] = note_type
        if request.note is not None:
            body["note"] = request.note
        warehouse.mutate("/warehouse/ledger-notes", body, "note_number")
    elif stage == "remove_stock":
        warehouse.mutate("/warehouse/stock/removals", body, "movement_number")
    else:
        warehouse.mutate("/warehouse/stock/additions", body, "movement_number")


# dex:group group-id:validation group-label:"Validate stock"
# dex:explanation text:"Check the source balance before any warehouse mutation."
class CheckStock(Step[TransferRequest]):
    def __init__(self, warehouse: Warehouse) -> None:
        self.warehouse = warehouse

    def get_step_options(self) -> StepOptions:
        return _retry_options(FORWARD_BUDGET, 15).on_execute_failure_proceed_to(StockCheckFailed)

    def execute(self, context: Context, input: TransferRequest) -> StepDecision:
        REQUEST.set(context, input)
        available = self.warehouse.stock(input.source, input.product)
        if available < input.quantity:
            state = TransferState(
                status="refused",
                phase="done",
                failure=f"Insufficient stock: requested {input.quantity}, available {available}",
            )
            STATE.set(context, state)
            return graceful_complete(state)
        STATE.set(context, TransferState(phase="dispatch_note"))
        return go_to(WriteDispatchNote, input)


# dex:group group-id:movement group-label:"Move stock"
# dex:explanation text:"Write the dispatch note to the source ledger."
class WriteDispatchNote(Step[TransferRequest]):
    def __init__(self, warehouse: Warehouse) -> None:
        self.warehouse = warehouse

    def get_step_options(self) -> StepOptions:
        return _retry_options(FORWARD_BUDGET, 15).on_execute_failure_proceed_to(BeginReversal)

    def execute(self, context: Context, input: TransferRequest) -> StepDecision:
        _write_effect(self.warehouse, context, input, "dispatch_note", input.source, note_type="dispatch")
        STATE.set(context, TransferState(phase="remove_stock"))
        return go_to(RemoveSourceStock, input)


# dex:group group-id:movement group-label:"Move stock"
# dex:explanation text:"Remove the requested units from the source warehouse."
class RemoveSourceStock(Step[TransferRequest]):
    def __init__(self, warehouse: Warehouse) -> None:
        self.warehouse = warehouse

    def get_step_options(self) -> StepOptions:
        return _retry_options(FORWARD_BUDGET, 15).on_execute_failure_proceed_to(BeginReversal)

    def execute(self, context: Context, input: TransferRequest) -> StepDecision:
        _write_effect(self.warehouse, context, input, "remove_stock", input.source)
        STATE.set(context, TransferState(phase="arrival_note"))
        return go_to(WriteArrivalNote, input)


# dex:group group-id:movement group-label:"Move stock"
# dex:explanation text:"Write the arrival note to the destination ledger."
class WriteArrivalNote(Step[TransferRequest]):
    def __init__(self, warehouse: Warehouse) -> None:
        self.warehouse = warehouse

    def get_step_options(self) -> StepOptions:
        return _retry_options(FORWARD_BUDGET, 15).on_execute_failure_proceed_to(BeginReversal)

    def execute(self, context: Context, input: TransferRequest) -> StepDecision:
        _write_effect(self.warehouse, context, input, "arrival_note", input.destination, note_type="arrival")
        STATE.set(context, TransferState(phase="add_stock"))
        return go_to(AddDestinationStock, input)


# dex:group group-id:movement group-label:"Move stock"
# dex:explanation text:"Add the requested units to the destination warehouse."
class AddDestinationStock(Step[TransferRequest]):
    def __init__(self, warehouse: Warehouse) -> None:
        self.warehouse = warehouse

    def get_step_options(self) -> StepOptions:
        return _retry_options(FORWARD_BUDGET, 15).on_execute_failure_proceed_to(BeginReversal)

    def execute(self, context: Context, input: TransferRequest) -> StepDecision:
        _write_effect(self.warehouse, context, input, "add_stock", input.destination)
        state = TransferState(status="completed", phase="done")
        STATE.set(context, state)
        return graceful_complete(state)


def _failure_detail(context: Context) -> str:
    error = context.recovery_error
    return error.detail if error else "Dex did not record a failure detail"


# dex:group group-id:validation group-label:"Validate stock"
# dex:explanation text:"Record a stock check that exhausted its retries."
class StockCheckFailed(Step[TransferRequest]):
    def execute(self, context: Context, input: TransferRequest) -> StepDecision:
        REQUEST.set(context, input)
        STATE.set(
            context,
            TransferState(
                status="failed", phase="done", failed_stage="check_stock",
                failure=_failure_detail(context),
            ),
        )
        return force_fail("Source stock check exhausted its retries")


# dex:group group-id:movement group-label:"Move stock"
# dex:explanation text:"Record the failed mutation and start reversal."
class BeginReversal(Step[TransferRequest]):
    def execute(self, context: Context, input: TransferRequest) -> StepDecision:
        state = _state(context)
        STATE.set(
            context,
            replace(
                state, phase="reversing", failed_stage=state.phase,
                failure=_failure_detail(context), reversal="in_progress",
            ),
        )
        return go_to(ReverseTransfer, input)


# dex:group group-id:movement group-label:"Move stock"
# dex:explanation text:"Reverse the possibly applied mutation and all previous mutations."
class ReverseTransfer(Step[TransferRequest]):
    def __init__(self, warehouse: Warehouse) -> None:
        self.warehouse = warehouse

    def get_step_options(self) -> StepOptions:
        return _retry_options(REVERSAL_BUDGET, 50).on_execute_failure_proceed_to(ReversalUnconfirmed)

    def wait_for(self, context: Context, input: TransferRequest) -> Wait:
        # A disconnected Worker may have left a bounded warehouse request in flight.
        return Wait.until(Timer.by_duration(SETTLE_DELAY))

    def execute(
        self, context: Context, input: TransferRequest
    ) -> Generator[StepOutput, None, StepDecision]:
        state = _state(context)
        last_stage = MUTATIONS.index(state.failed_stage)
        confirmed = context.get_last_heartbeat_value(list[str]) or []
        errors = []
        for stage in reversed(MUTATIONS[:last_stage + 1]):
            if stage in confirmed:
                continue
            try:
                self.warehouse.reverse(
                    context.flow_id,
                    _reference(context, f"reverse:{stage}"),
                    _reference(context, stage),
                )
            except WarehouseError as error:
                # Keep undoing other effects if one warehouse operation is unavailable.
                errors.append(f"{stage}: {error}")
            else:
                confirmed.append(stage)
                yield heartbeat(confirmed)
        if errors:
            raise WarehouseError("Unconfirmed reversals: " + ", ".join(errors))
        STATE.set(context, replace(state, status="failed", phase="done", reversal="completed"))
        return force_fail("Transfer failed and warehouse operations were reversed")


# dex:group group-id:movement group-label:"Move stock"
# dex:explanation text:"Expose that the transfer failed and some reversals could not be confirmed."
class ReversalUnconfirmed(Step[TransferRequest]):
    def execute(self, context: Context, input: TransferRequest) -> StepDecision:
        STATE.set(
            context,
            replace(
                _state(context), status="failed", phase="done",
                reversal="unconfirmed", reversal_error=_failure_detail(context),
            ),
        )
        return force_fail("Transfer failed and reversal exhausted its retries")


class WarehouseTransfer(Flow[TransferRequest]):
    def __init__(self, warehouse: Warehouse) -> None:
        self.check_stock = CheckStock(warehouse)
        self.dispatch = WriteDispatchNote(warehouse)
        self.remove = RemoveSourceStock(warehouse)
        self.arrival = WriteArrivalNote(warehouse)
        self.add = AddDestinationStock(warehouse)
        self.stock_check_failed = StockCheckFailed()
        self.begin_reversal = BeginReversal()
        self.reverse = ReverseTransfer(warehouse)
        self.reversal_unconfirmed = ReversalUnconfirmed()

    def get_steps(self) -> StepList[TransferRequest]:
        return StepList.start_step(self.check_stock).other_steps(
            self.dispatch, self.remove, self.arrival, self.add,
            self.stock_check_failed, self.begin_reversal, self.reverse, self.reversal_unconfirmed,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(REQUEST, STATE)
