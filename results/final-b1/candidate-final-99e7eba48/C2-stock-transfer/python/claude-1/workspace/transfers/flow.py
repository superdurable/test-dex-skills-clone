from dataclasses import dataclass
from datetime import timedelta

from dex import (
    Attribute, Context, Flow, PersistenceSchema, RetryPolicy, Step, StepDecision,
    StepList, StepOptions, go_to, graceful_complete,
)

from .warehouse import WarehouseApi

# Business statuses staff can read at any time.
IN_PROGRESS, COMPLETED, REFUSED, FAILED = "in_progress", "completed", "refused", "failed"

STAGE_RETRY_LIMIT = timedelta(hours=1)
REVERSAL_RETRY_LIMIT = timedelta(days=1)
CALL_TIMEOUT = timedelta(seconds=30)


@dataclass(frozen=True)
class TransferRequest:
    transfer_id: str
    product: str
    source_warehouse: str
    destination_warehouse: str
    quantity: int
    note: str = ""


@dataclass(frozen=True)
class TransferOutcome:
    status: str
    reason: str = ""


STATUS = Attribute("transfer-status", str)   # in_progress | completed | refused | failed
STAGE = Attribute("transfer-stage", str)     # which stage is running / last finished
REASON = Attribute("transfer-reason", str)   # why refused or failed
REVERSAL = Attribute("transfer-reversal", str)  # "" | in_progress | done | incomplete


def ref(request: TransferRequest, what: str) -> str:
    """Stable warehouse reference: the same for every retry of the same operation."""
    return f"{request.transfer_id}/{what}"


# dex:group group-id:reversal group-label:"Reversal"
# dex:explanation text:"Reverse every stage, including one that may have applied before timing out."
class ReverseTransfer(Step[TransferRequest]):
    """Undo failed transfer; reached after a stage exhausted its 1 hour of retries."""

    def __init__(self, warehouse: WarehouseApi) -> None:
        self.warehouse = warehouse

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=5),
            execute_retry=RetryPolicy(total_duration=REVERSAL_RETRY_LIMIT),
        ).on_execute_failure_proceed_to(AbandonReversal)

    def execute(self, context: Context, input: TransferRequest) -> StepDecision:
        r, w = input, self.warehouse
        STAGE.set(context, "reversing")
        REVERSAL.set(context, "in_progress")
        # Reverse in the opposite order. Reversing a stage that never ran is a no-op,
        # and every reversal has its own stable reference, so retries never double-apply.
        w.reverse_add_units(ref(r, "undo-add"), ref(r, "add"), r.destination_warehouse, r.product, r.quantity)
        w.reverse_ledger_note(ref(r, "undo-arrival-note"), ref(r, "arrival-note"), r.destination_warehouse)
        w.reverse_remove_units(ref(r, "undo-remove"), ref(r, "remove"), r.source_warehouse, r.product, r.quantity)
        w.reverse_ledger_note(ref(r, "undo-dispatch-note"), ref(r, "dispatch-note"), r.source_warehouse)
        STATUS.set(context, FAILED)
        REVERSAL.set(context, "done")
        REASON.set(context, "a warehouse stage kept failing for 1 hour; all stages were reversed")
        return graceful_complete(TransferOutcome(FAILED, "stages reversed"))


# dex:group group-id:reversal group-label:"Reversal"
# dex:explanation text:"Record that reversal could not finish within a day so staff can intervene."
class AbandonReversal(Step[TransferRequest]):
    def execute(self, context: Context, input: TransferRequest) -> StepDecision:
        STATUS.set(context, FAILED)
        REVERSAL.set(context, "incomplete")
        REASON.set(context, "reversal still failing after 1 day; manual correction needed")
        return graceful_complete(TransferOutcome(FAILED, "reversal incomplete"))


# dex:group group-id:check group-label:"Check"
# dex:explanation text:"Refuse the transfer, changing nothing, if the source lacks enough units."
class CheckSourceStock(Step[TransferRequest]):
    def __init__(self, warehouse: WarehouseApi) -> None:
        self.warehouse = warehouse

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=CALL_TIMEOUT,
            execute_retry=RetryPolicy(total_duration=STAGE_RETRY_LIMIT),
        ).on_execute_failure_proceed_to(ReverseTransfer)

    def execute(self, context: Context, input: TransferRequest) -> StepDecision:
        if input.quantity <= 0 or input.source_warehouse == input.destination_warehouse:
            STATUS.set(context, REFUSED)
            REASON.set(context, "invalid quantity or identical warehouses")
            return graceful_complete(TransferOutcome(REFUSED, "invalid request"))
        have = self.warehouse.get_stock(input.source_warehouse, input.product)
        if have < input.quantity:
            STATUS.set(context, REFUSED)
            REASON.set(context, f"source has {have} units, {input.quantity} requested")
            return graceful_complete(TransferOutcome(REFUSED, "insufficient stock"))
        STAGE.set(context, "checked")
        return go_to(WriteDispatchNote, input)


# dex:group group-id:transfer group-label:"Transfer"
# dex:explanation text:"Write the dispatch note in the source warehouse ledger."
class WriteDispatchNote(Step[TransferRequest]):
    def __init__(self, warehouse: WarehouseApi) -> None:
        self.warehouse = warehouse

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=CALL_TIMEOUT,
            execute_retry=RetryPolicy(total_duration=STAGE_RETRY_LIMIT),
        ).on_execute_failure_proceed_to(ReverseTransfer)

    def execute(self, context: Context, input: TransferRequest) -> StepDecision:
        self.warehouse.write_ledger_note(
            ref(input, "dispatch-note"), input.source_warehouse,
            f"dispatch {input.quantity} x {input.product} to {input.destination_warehouse}. {input.note}")
        STAGE.set(context, "dispatch_note_written")
        return go_to(RemoveFromSource, input)


# dex:group group-id:transfer group-label:"Transfer"
# dex:explanation text:"Remove the units from the source warehouse."
class RemoveFromSource(Step[TransferRequest]):
    def __init__(self, warehouse: WarehouseApi) -> None:
        self.warehouse = warehouse

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=CALL_TIMEOUT,
            execute_retry=RetryPolicy(total_duration=STAGE_RETRY_LIMIT),
        ).on_execute_failure_proceed_to(ReverseTransfer)

    def execute(self, context: Context, input: TransferRequest) -> StepDecision:
        self.warehouse.remove_units(
            ref(input, "remove"), input.source_warehouse, input.product, input.quantity)
        STAGE.set(context, "units_removed")
        return go_to(WriteArrivalNote, input)


# dex:group group-id:transfer group-label:"Transfer"
# dex:explanation text:"Write the arrival note in the destination warehouse ledger."
class WriteArrivalNote(Step[TransferRequest]):
    def __init__(self, warehouse: WarehouseApi) -> None:
        self.warehouse = warehouse

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=CALL_TIMEOUT,
            execute_retry=RetryPolicy(total_duration=STAGE_RETRY_LIMIT),
        ).on_execute_failure_proceed_to(ReverseTransfer)

    def execute(self, context: Context, input: TransferRequest) -> StepDecision:
        self.warehouse.write_ledger_note(
            ref(input, "arrival-note"), input.destination_warehouse,
            f"arrival {input.quantity} x {input.product} from {input.source_warehouse}. {input.note}")
        STAGE.set(context, "arrival_note_written")
        return go_to(AddToDestination, input)


# dex:group group-id:transfer group-label:"Transfer"
# dex:explanation text:"Add the units to the destination warehouse and complete the transfer."
class AddToDestination(Step[TransferRequest]):
    def __init__(self, warehouse: WarehouseApi) -> None:
        self.warehouse = warehouse

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=CALL_TIMEOUT,
            execute_retry=RetryPolicy(total_duration=STAGE_RETRY_LIMIT),
        ).on_execute_failure_proceed_to(ReverseTransfer)

    def execute(self, context: Context, input: TransferRequest) -> StepDecision:
        self.warehouse.add_units(
            ref(input, "add"), input.destination_warehouse, input.product, input.quantity)
        STAGE.set(context, "units_added")
        STATUS.set(context, COMPLETED)
        return graceful_complete(TransferOutcome(COMPLETED))


class StockTransferFlow(Flow[TransferRequest]):
    def __init__(self, warehouse: WarehouseApi) -> None:
        self.write_dispatch_note = WriteDispatchNote(warehouse)
        self.remove_from_source = RemoveFromSource(warehouse)
        self.write_arrival_note = WriteArrivalNote(warehouse)
        self.add_to_destination = AddToDestination(warehouse)
        self.reverse_transfer = ReverseTransfer(warehouse)
        self.abandon_reversal = AbandonReversal()
        self.check_source_stock = CheckSourceStock(warehouse)

    def get_steps(self) -> StepList[TransferRequest]:
        return StepList.start_step(self.check_source_stock).other_steps(
            self.write_dispatch_note, self.remove_from_source, self.write_arrival_note,
            self.add_to_destination, self.reverse_transfer, self.abandon_reversal)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATUS, STAGE, REASON, REVERSAL)
