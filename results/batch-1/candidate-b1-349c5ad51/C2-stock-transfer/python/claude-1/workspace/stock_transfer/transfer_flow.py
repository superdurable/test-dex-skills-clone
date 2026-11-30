"""StockTransferFlow: one durable run per stock transfer between warehouses."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import timedelta

from dex import (
    Attribute,
    Context,
    Flow,
    PersistenceSchema,
    RetryPolicy,
    Step,
    StepDecision,
    StepList,
    StepOptions,
    force_fail,
    go_to,
    graceful_complete,
)

from . import transfer_ops as ops
from .warehouse_system import WarehouseSystem

@dataclass(frozen=True)
class Transfer:
    transfer_id: str
    product: str
    quantity: int
    source_warehouse: str
    destination_warehouse: str
    note: str = ""


# Status values staff see.
IN_PROGRESS = "IN_PROGRESS"
COMPLETED = "COMPLETED"
REFUSED = "REFUSED"
FAILED = "FAILED"

# Reversal progress (only meaningful for a failed transfer).
REVERSING = "REVERSING"
REVERSED = "REVERSED"
REVERSAL_INCOMPLETE = "REVERSAL_INCOMPLETE"

TRANSFER = Attribute("transfer", Transfer)
STATUS = Attribute("status", str)
STAGE = Attribute("last-completed-stage", str)
REASON = Attribute("reason", str)
REVERSAL = Attribute("reversal", str)

# Every stage keeps trying for up to 1 hour. One attempt is bounded at 60 s, so
# the last attempt can end slightly after the hour (Dex checks the budget only
# after an attempt fails).
STAGE_RETRY = RetryPolicy(
    initial_interval=timedelta(seconds=1),
    backoff_coefficient=2.0,
    maximum_interval=timedelta(minutes=1),
    total_duration=timedelta(hours=1),
)
# The reversal keeps trying for up to 1 day.
REVERSAL_RETRY = RetryPolicy(
    initial_interval=timedelta(seconds=1),
    backoff_coefficient=2.0,
    maximum_interval=timedelta(minutes=5),
    total_duration=timedelta(days=1),
)
ATTEMPT_LIMIT = timedelta(seconds=60)


def _stage_options() -> StepOptions:
    return StepOptions(
        execute_method_timeout=ATTEMPT_LIMIT,
        heartbeat_timeout=ATTEMPT_LIMIT,
        execute_retry=STAGE_RETRY,
    ).on_execute_failure_proceed_to(StartReversal)


# dex:group group-id:intake group-label:"Intake"
# dex:explanation text:"Record that the transfer is in progress."
class AcceptTransfer(Step[Transfer]):
    def execute(self, context: Context, input: Transfer) -> StepDecision:
        TRANSFER.set(context, input)
        STATUS.set(context, IN_PROGRESS)
        STAGE.set(context, ops.ACCEPTED)
        return go_to(CheckSourceStock, input)


# dex:group group-id:intake group-label:"Intake"
# dex:explanation text:"Refuse the transfer unless the source warehouse has enough units."
class CheckSourceStock(Step[Transfer]):
    def __init__(self, warehouse: WarehouseSystem) -> None:
        self._warehouse = warehouse

    def get_step_options(self) -> StepOptions:
        return _stage_options()

    def execute(self, context: Context, input: Transfer) -> StepDecision:
        if input.quantity <= 0:
            STATUS.set(context, REFUSED)
            REASON.set(context, "quantity must be positive")
            return graceful_complete("refused")
        available = self._warehouse.get_stock(input.source_warehouse, input.product)
        if available < input.quantity:
            STATUS.set(context, REFUSED)
            REASON.set(context, f"source has {available} units, {input.quantity} requested")
            return graceful_complete("refused")
        STAGE.set(context, ops.CHECKED)
        return go_to(WriteDispatchNote, input)


# dex:group group-id:source group-label:"Source warehouse"
# dex:explanation text:"Write the dispatch note in the source warehouse ledger."
class WriteDispatchNote(Step[Transfer]):
    def __init__(self, warehouse: WarehouseSystem) -> None:
        self._warehouse = warehouse

    def get_step_options(self) -> StepOptions:
        return _stage_options()

    def execute(self, context: Context, input: Transfer) -> StepDecision:
        ops.apply_stage(self._warehouse, input, ops.DISPATCH_NOTE)
        STAGE.set(context, ops.DISPATCH_NOTE)
        return go_to(RemoveUnitsFromSource, input)


# dex:group group-id:source group-label:"Source warehouse"
# dex:explanation text:"Remove the units from the source warehouse."
class RemoveUnitsFromSource(Step[Transfer]):
    def __init__(self, warehouse: WarehouseSystem) -> None:
        self._warehouse = warehouse

    def get_step_options(self) -> StepOptions:
        return _stage_options()

    def execute(self, context: Context, input: Transfer) -> StepDecision:
        ops.apply_stage(self._warehouse, input, ops.SOURCE_REMOVED)
        STAGE.set(context, ops.SOURCE_REMOVED)
        return go_to(WriteArrivalNote, input)


# dex:group group-id:destination group-label:"Destination warehouse"
# dex:explanation text:"Write the arrival note in the destination warehouse ledger."
class WriteArrivalNote(Step[Transfer]):
    def __init__(self, warehouse: WarehouseSystem) -> None:
        self._warehouse = warehouse

    def get_step_options(self) -> StepOptions:
        return _stage_options()

    def execute(self, context: Context, input: Transfer) -> StepDecision:
        ops.apply_stage(self._warehouse, input, ops.ARRIVAL_NOTE)
        STAGE.set(context, ops.ARRIVAL_NOTE)
        return go_to(AddUnitsToDestination, input)


# dex:group group-id:destination group-label:"Destination warehouse"
# dex:explanation text:"Add the units to the destination warehouse and complete the transfer."
class AddUnitsToDestination(Step[Transfer]):
    def __init__(self, warehouse: WarehouseSystem) -> None:
        self._warehouse = warehouse

    def get_step_options(self) -> StepOptions:
        return _stage_options()

    def execute(self, context: Context, input: Transfer) -> StepDecision:
        ops.apply_stage(self._warehouse, input, ops.DESTINATION_ADDED)
        STAGE.set(context, ops.DESTINATION_ADDED)
        STATUS.set(context, COMPLETED)
        return graceful_complete("completed")


# dex:group group-id:reversal group-label:"Reversal"
# dex:explanation text:"Record the stage failure and begin undoing the stages already done."
class StartReversal(Step[Transfer]):
    def get_step_options(self) -> StepOptions:
        return StepOptions()

    def execute(self, context: Context, input: Transfer) -> StepDecision:
        failure = context.recovery_error
        REASON.set(context, failure.detail if failure is not None else "a stage failed")
        REVERSAL.set(context, REVERSING)
        return go_to(ReverseCompletedStages, input)


# dex:group group-id:reversal group-label:"Reversal"
# dex:explanation text:"Undo every stage already done, then mark the transfer failed."
class ReverseCompletedStages(Step[Transfer]):
    def __init__(self, warehouse: WarehouseSystem) -> None:
        self._warehouse = warehouse

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=ATTEMPT_LIMIT,
            heartbeat_timeout=ATTEMPT_LIMIT,
            execute_retry=REVERSAL_RETRY,
        ).on_execute_failure_proceed_to(MarkReversalIncomplete)

    def execute(self, context: Context, input: Transfer) -> StepDecision:
        ops.reverse_transfer(self._warehouse, input, STAGE.get(context))
        REVERSAL.set(context, REVERSED)
        STATUS.set(context, FAILED)
        return graceful_complete("failed")


# dex:group group-id:reversal group-label:"Reversal"
# dex:explanation text:"Mark the transfer failed with its reversal unfinished, for an operator."
class MarkReversalIncomplete(Step[Transfer]):
    def execute(self, context: Context, input: Transfer) -> StepDecision:
        STATUS.set(context, FAILED)
        REVERSAL.set(context, REVERSAL_INCOMPLETE)
        return force_fail("transfer failed and could not be fully reversed within 1 day")


class StockTransferFlow(Flow[Transfer]):
    def __init__(self, warehouse: WarehouseSystem) -> None:
        self.accept_transfer = AcceptTransfer()
        self.check_source_stock = CheckSourceStock(warehouse)
        self.write_dispatch_note = WriteDispatchNote(warehouse)
        self.remove_units_from_source = RemoveUnitsFromSource(warehouse)
        self.write_arrival_note = WriteArrivalNote(warehouse)
        self.add_units_to_destination = AddUnitsToDestination(warehouse)
        self.start_reversal = StartReversal()
        self.reverse_completed_stages = ReverseCompletedStages(warehouse)
        self.mark_reversal_incomplete = MarkReversalIncomplete()

    def get_steps(self) -> StepList[Transfer]:
        return StepList.start_step(self.accept_transfer).other_steps(
            self.check_source_stock,
            self.write_dispatch_note,
            self.remove_units_from_source,
            self.write_arrival_note,
            self.add_units_to_destination,
            self.start_reversal,
            self.reverse_completed_stages,
            self.mark_reversal_incomplete,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(TRANSFER, STATUS, STAGE, REASON, REVERSAL)
