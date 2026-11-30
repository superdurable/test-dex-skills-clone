"""StockTransferFlow: move stock in four stages, reversing them if a stage keeps failing."""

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

from stock_transfer.warehouse_service import (
    ADD_DESTINATION_UNITS,
    REMOVE_SOURCE_UNITS,
    WRITE_ARRIVAL_NOTE,
    WRITE_DISPATCH_NOTE,
    WarehouseServiceClient,
)

TRANSFER_STATUS = Attribute("transfer-status", str)
REVERSAL_RETRY = RetryPolicy(total_duration=timedelta(days=1))


@dataclass
class StockTransfer:
    transfer_id: str
    product: str
    quantity: int
    source_warehouse: str
    destination_warehouse: str
    note: str = ""


def operation_reference(context: Context, operation: str) -> str:
    """Stable per run and per operation, so a retry never applies a change twice."""
    return f"{context.flow_id}-{operation}"


# dex:group group-id:reversal group-label:"Reversal"
# dex:explanation text:"Undo every stage in reverse order, then fail the transfer."
class ReverseTransfer(Step[StockTransfer]):
    def __init__(self, warehouse: WarehouseServiceClient) -> None:
        self.warehouse = warehouse

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_retry=REVERSAL_RETRY)

    def execute(self, context: Context, input: StockTransfer) -> StepDecision:
        # Each undo does nothing when its stage was never applied.
        for stage in (ADD_DESTINATION_UNITS, WRITE_ARRIVAL_NOTE, REMOVE_SOURCE_UNITS, WRITE_DISPATCH_NOTE):
            self.warehouse.undo_operation(
                stage,
                operation_reference(context, stage),
                f"{context.flow_id}-undo-{stage}",
                input.transfer_id,
            )
        TRANSFER_STATUS.set(context, "failed")
        return force_fail("the transfer failed and every stage was reversed")


def stage_options() -> StepOptions:
    return StepOptions(
        execute_retry=RetryPolicy(total_duration=timedelta(hours=1))
    ).on_execute_failure_proceed_to(ReverseTransfer, StepOptions(execute_retry=REVERSAL_RETRY))


# dex:group group-id:check group-label:"Check"
# dex:explanation text:"Refuse the transfer when the source warehouse lacks units."
class CheckSourceStock(Step[StockTransfer]):
    def __init__(self, warehouse: WarehouseServiceClient) -> None:
        self.warehouse = warehouse

    def execute(self, context: Context, input: StockTransfer) -> StepDecision:
        if not self.warehouse.has_units(input.source_warehouse, input.product, input.quantity):
            TRANSFER_STATUS.set(context, "refused")
            return force_fail("the source warehouse does not have enough units")
        TRANSFER_STATUS.set(context, "in-progress")
        return go_to(WriteDispatchNote, input)


# dex:group group-id:transfer group-label:"Transfer"
# dex:explanation text:"Write the dispatch note in the source warehouse's ledger."
class WriteDispatchNote(Step[StockTransfer]):
    def __init__(self, warehouse: WarehouseServiceClient) -> None:
        self.warehouse = warehouse

    def get_step_options(self) -> StepOptions:
        return stage_options()

    def execute(self, context: Context, input: StockTransfer) -> StepDecision:
        self.warehouse.apply_operation(
            WRITE_DISPATCH_NOTE,
            operation_reference(context, WRITE_DISPATCH_NOTE),
            input.transfer_id,
            input.source_warehouse,
            input.product,
            input.quantity,
            input.note,
        )
        return go_to(RemoveSourceUnits, input)


# dex:group group-id:transfer group-label:"Transfer"
# dex:explanation text:"Remove the units from the source warehouse."
class RemoveSourceUnits(Step[StockTransfer]):
    def __init__(self, warehouse: WarehouseServiceClient) -> None:
        self.warehouse = warehouse

    def get_step_options(self) -> StepOptions:
        return stage_options()

    def execute(self, context: Context, input: StockTransfer) -> StepDecision:
        self.warehouse.apply_operation(
            REMOVE_SOURCE_UNITS,
            operation_reference(context, REMOVE_SOURCE_UNITS),
            input.transfer_id,
            input.source_warehouse,
            input.product,
            input.quantity,
        )
        return go_to(WriteArrivalNote, input)


# dex:group group-id:transfer group-label:"Transfer"
# dex:explanation text:"Write the arrival note in the destination warehouse's ledger."
class WriteArrivalNote(Step[StockTransfer]):
    def __init__(self, warehouse: WarehouseServiceClient) -> None:
        self.warehouse = warehouse

    def get_step_options(self) -> StepOptions:
        return stage_options()

    def execute(self, context: Context, input: StockTransfer) -> StepDecision:
        self.warehouse.apply_operation(
            WRITE_ARRIVAL_NOTE,
            operation_reference(context, WRITE_ARRIVAL_NOTE),
            input.transfer_id,
            input.destination_warehouse,
            input.product,
            input.quantity,
            input.note,
        )
        return go_to(AddDestinationUnits, input)


# dex:group group-id:transfer group-label:"Transfer"
# dex:explanation text:"Add the units to the destination warehouse and complete the transfer."
class AddDestinationUnits(Step[StockTransfer]):
    def __init__(self, warehouse: WarehouseServiceClient) -> None:
        self.warehouse = warehouse

    def get_step_options(self) -> StepOptions:
        return stage_options()

    def execute(self, context: Context, input: StockTransfer) -> StepDecision:
        self.warehouse.apply_operation(
            ADD_DESTINATION_UNITS,
            operation_reference(context, ADD_DESTINATION_UNITS),
            input.transfer_id,
            input.destination_warehouse,
            input.product,
            input.quantity,
        )
        TRANSFER_STATUS.set(context, "completed")
        return graceful_complete(f"moved {input.quantity} {input.product}")


class StockTransferFlow(Flow[StockTransfer]):
    def __init__(self, warehouse: WarehouseServiceClient) -> None:
        self.check_source_stock = CheckSourceStock(warehouse)
        self.write_dispatch_note = WriteDispatchNote(warehouse)
        self.remove_source_units = RemoveSourceUnits(warehouse)
        self.write_arrival_note = WriteArrivalNote(warehouse)
        self.add_destination_units = AddDestinationUnits(warehouse)
        self.reverse_transfer = ReverseTransfer(warehouse)

    def get_steps(self) -> StepList[StockTransfer]:
        return StepList.start_step(self.check_source_stock).other_steps(
            self.write_dispatch_note,
            self.remove_source_units,
            self.write_arrival_note,
            self.add_destination_units,
            self.reverse_transfer,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(TRANSFER_STATUS)
