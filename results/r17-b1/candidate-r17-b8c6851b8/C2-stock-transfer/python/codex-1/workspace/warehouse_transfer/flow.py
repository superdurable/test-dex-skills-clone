"""The warehouse transfer and its compensation path."""

import re
from dataclasses import dataclass, replace
from datetime import timedelta

from dex import (
    AsyncContext,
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
    force_fail,
    go_to,
    graceful_complete,
)

from .warehouse import Warehouse, WarehouseError


CHECK_STOCK = "check_stock"
DISPATCH = "dispatch"
REMOVE = "remove"
ARRIVAL = "arrival"
ADD = "add"
FORWARD_STAGES = (DISPATCH, REMOVE, ARRIVAL, ADD)
FORWARD_RETRY_BUDGET = timedelta(hours=1)
ROLLBACK_RETRY_BUDGET = timedelta(days=1)


@dataclass(frozen=True)
class TransferRequest:
    transfer_id: str
    source: str
    destination: str
    product: str
    quantity: int
    note: str | None = None

    def __post_init__(self) -> None:
        validate_transfer_id(self.transfer_id)
        if not all(
            isinstance(value, str) and value.strip()
            for value in (self.source, self.destination, self.product)
        ):
            raise ValueError("Source, destination, and product must be nonempty")
        if self.source == self.destination:
            raise ValueError("Source and destination must be different warehouses")
        if type(self.quantity) is not int or self.quantity <= 0:
            raise ValueError("Quantity must be a positive integer")
        if self.note is not None and not isinstance(self.note, str):
            raise ValueError("Note must be text")

    def reference(self, stage: str) -> str:
        return f"{self.transfer_id}:{stage}"


def validate_transfer_id(transfer_id: str) -> None:
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}", transfer_id):
        raise ValueError("Transfer ID must be 1–128 letters, digits, dots, underscores, or hyphens")


@dataclass(frozen=True)
class TransferState:
    status: str = "in_progress"
    stage: str = CHECK_STOCK
    rollback: str | None = None
    reason: str | None = None


TRANSFER_STATE = Attribute("warehouse-transfer-state", TransferState)


def warehouse_step_options(budget: timedelta, seconds: int) -> StepOptions:
    return StepOptions(
        execute_method_timeout=timedelta(seconds=seconds),
        heartbeat_timeout=timedelta(seconds=seconds),
        execute_durability=StepDurability.SYNC,
        execute_retry=RetryPolicy(
            total_duration=budget,
            initial_interval=timedelta(seconds=1),
            maximum_interval=timedelta(seconds=15),
        ),
    )


async def apply_stage(
    warehouse: Warehouse,
    request: TransferRequest,
    stage: str,
    endpoint: str,
    location: str,
    *,
    ledger: bool = False,
) -> None:
    payload: dict[str, str | int] = {
        "reference": request.reference(stage),
        "transfer_id": request.transfer_id,
        "warehouse": location,
        "product": request.product,
        "quantity": request.quantity,
    }
    if ledger:
        payload["note_type"] = stage
        if request.note is not None:
            payload["note"] = request.note
    await warehouse.apply(endpoint, payload)


# dex:group group-id:forward group-label:"Move stock"
# dex:explanation text:"Check source stock before making any warehouse changes."
class CheckSourceStock(Step[TransferRequest]):
    def __init__(self, warehouse: Warehouse) -> None:
        self.warehouse = warehouse

    def get_step_options(self) -> StepOptions:
        return warehouse_step_options(FORWARD_RETRY_BUDGET, 20).on_execute_failure_proceed_to(
            RecordFailure
        )

    async def execute(self, context: AsyncContext, input: TransferRequest) -> StepDecision:
        units = await self.warehouse.stock(input.source, input.product)
        if units < input.quantity:
            TRANSFER_STATE.set(context, TransferState(
                status="refused",
                reason=f"Source has {units} units and {input.quantity} were requested",
            ))
            return graceful_complete("refused")
        TRANSFER_STATE.set(context, TransferState(stage=DISPATCH))
        return go_to(WriteDispatch, input)


# dex:group group-id:forward group-label:"Move stock"
# dex:explanation text:"Write the dispatch note in the source ledger."
class WriteDispatch(Step[TransferRequest]):
    def __init__(self, warehouse: Warehouse) -> None:
        self.warehouse = warehouse

    def get_step_options(self) -> StepOptions:
        return warehouse_step_options(FORWARD_RETRY_BUDGET, 20).on_execute_failure_proceed_to(
            BeginRollback
        )

    async def execute(self, context: AsyncContext, input: TransferRequest) -> StepDecision:
        await apply_stage(
            self.warehouse, input, DISPATCH, "/warehouse/ledger-notes", input.source, ledger=True
        )
        TRANSFER_STATE.set(context, TransferState(stage=REMOVE))
        return go_to(RemoveSourceStock, input)


# dex:group group-id:forward group-label:"Move stock"
# dex:explanation text:"Remove the quantity from the source warehouse."
class RemoveSourceStock(Step[TransferRequest]):
    def __init__(self, warehouse: Warehouse) -> None:
        self.warehouse = warehouse

    def get_step_options(self) -> StepOptions:
        return warehouse_step_options(FORWARD_RETRY_BUDGET, 20).on_execute_failure_proceed_to(
            BeginRollback
        )

    async def execute(self, context: AsyncContext, input: TransferRequest) -> StepDecision:
        await apply_stage(
            self.warehouse, input, REMOVE, "/warehouse/stock/removals", input.source
        )
        TRANSFER_STATE.set(context, TransferState(stage=ARRIVAL))
        return go_to(WriteArrival, input)


# dex:group group-id:forward group-label:"Move stock"
# dex:explanation text:"Write the arrival note in the destination ledger."
class WriteArrival(Step[TransferRequest]):
    def __init__(self, warehouse: Warehouse) -> None:
        self.warehouse = warehouse

    def get_step_options(self) -> StepOptions:
        return warehouse_step_options(FORWARD_RETRY_BUDGET, 20).on_execute_failure_proceed_to(
            BeginRollback
        )

    async def execute(self, context: AsyncContext, input: TransferRequest) -> StepDecision:
        await apply_stage(
            self.warehouse, input, ARRIVAL, "/warehouse/ledger-notes", input.destination,
            ledger=True,
        )
        TRANSFER_STATE.set(context, TransferState(stage=ADD))
        return go_to(AddDestinationStock, input)


# dex:group group-id:forward group-label:"Move stock"
# dex:explanation text:"Add the quantity to the destination warehouse and complete the transfer."
class AddDestinationStock(Step[TransferRequest]):
    def __init__(self, warehouse: Warehouse) -> None:
        self.warehouse = warehouse

    def get_step_options(self) -> StepOptions:
        return warehouse_step_options(FORWARD_RETRY_BUDGET, 20).on_execute_failure_proceed_to(
            BeginRollback
        )

    async def execute(self, context: AsyncContext, input: TransferRequest) -> StepDecision:
        await apply_stage(
            self.warehouse, input, ADD, "/warehouse/stock/additions", input.destination
        )
        TRANSFER_STATE.set(context, TransferState(status="completed", stage=ADD))
        return graceful_complete("completed")


# dex:group group-id:forward group-label:"Move stock"
# dex:explanation text:"Record the failed stage and start reversal."
class BeginRollback(Step[TransferRequest]):
    def execute(self, context: Context, input: TransferRequest) -> StepDecision:
        state = TRANSFER_STATE.get(context)
        reason = f"Retry budget exhausted at {state.stage}"
        TRANSFER_STATE.set(context, replace(state, rollback="in_progress", reason=reason))
        return go_to(ReverseTransfer, input)


# dex:group group-id:forward group-label:"Move stock"
# dex:explanation text:"Reverse attempted warehouse operations under a shared retry budget."
class ReverseTransfer(Step[TransferRequest]):
    def __init__(self, warehouse: Warehouse) -> None:
        self.warehouse = warehouse

    def get_step_options(self) -> StepOptions:
        return warehouse_step_options(ROLLBACK_RETRY_BUDGET, 45).on_execute_failure_proceed_to(
            RecordFailure
        )

    async def execute(self, context: AsyncContext, input: TransferRequest) -> StepDecision:
        state = TRANSFER_STATE.get(context)
        attempted_stages = FORWARD_STAGES[:FORWARD_STAGES.index(state.stage) + 1]
        confirmed = context.get_last_heartbeat_value(list[str]) or []
        pending = []
        for stage in reversed(attempted_stages):
            if stage in confirmed:
                continue
            try:
                await self.warehouse.reverse(input.transfer_id, input.reference(stage))
            except WarehouseError:
                # Give each prior stage a chance even if another reversal remains unavailable.
                pending.append(stage)
            else:
                confirmed.append(stage)
                await context.heartbeat(confirmed)
        if pending:
            raise WarehouseError(f"Reversals unconfirmed for {', '.join(pending)}")

        TRANSFER_STATE.set(context, replace(state, status="failed", rollback="restored"))
        return force_fail(state.reason or "Transfer stage failed")


# dex:group group-id:forward group-label:"Move stock"
# dex:explanation text:"Record a failed stock check or an unconfirmed rollback."
class RecordFailure(Step[TransferRequest]):
    def execute(self, context: Context, input: TransferRequest) -> StepDecision:
        state = TRANSFER_STATE.get(context)
        if state.rollback == "in_progress":
            reason = f"{state.reason}. Rollback retry budget exhausted"
            rollback = "unconfirmed"
        else:
            reason = "Source stock check retry budget exhausted"
            rollback = None
        TRANSFER_STATE.set(context, replace(
            state, status="failed", rollback=rollback, reason=reason
        ))
        return force_fail(reason)


class WarehouseTransfer(Flow[TransferRequest]):
    def __init__(self, warehouse: Warehouse) -> None:
        self.check_stock = CheckSourceStock(warehouse)
        self.dispatch = WriteDispatch(warehouse)
        self.remove = RemoveSourceStock(warehouse)
        self.arrival = WriteArrival(warehouse)
        self.add = AddDestinationStock(warehouse)
        self.begin_rollback = BeginRollback()
        self.reverse = ReverseTransfer(warehouse)
        self.fail = RecordFailure()

    def get_steps(self) -> StepList[TransferRequest]:
        return StepList.start_step(self.check_stock).other_steps(
            self.dispatch, self.remove, self.arrival, self.add, self.begin_rollback,
            self.reverse, self.fail,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(TRANSFER_STATE)
