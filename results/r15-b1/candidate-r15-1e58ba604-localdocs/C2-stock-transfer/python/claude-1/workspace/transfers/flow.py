"""StockTransferFlow: one durable Flow per stock transfer.

Stages (in order): dispatch note (source) -> remove units (source) ->
arrival note (destination) -> add units (destination).
Every warehouse call uses a reference derived from the transfer id and stage, so
retries / overlapping attempts are one operation. Compensation reverses every
stage in reverse order with its own deterministic reference; reversing an
operation that never applied is a no-op at the warehouse.
"""
import os
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    Attribute, Context, Flow, PersistenceSchema, RetryPolicy, Step, StepDecision,
    StepList, StepOptions, go_to, graceful_complete,
)

from . import warehouse as wh

# Status values staff see.
IN_PROGRESS, COMPLETED, REFUSED, FAILED = "in_progress", "completed", "refused", "failed"

STATUS = Attribute("transfer-status", str)
STAGE = Attribute("transfer-stage", str)      # last completed stage / current activity
DETAIL = Attribute("transfer-detail", str)    # human-readable reason or note

STAGES = ("dispatch_note", "remove_units", "arrival_note", "add_units")

STAGE_RETRY = RetryPolicy(initial_interval=timedelta(seconds=1), backoff_coefficient=2.0,
                          maximum_interval=timedelta(seconds=100), total_duration=timedelta(seconds=float(os.environ.get("STAGE_RETRY_SECONDS", 3600))))
REVERSAL_RETRY = RetryPolicy(initial_interval=timedelta(seconds=1), backoff_coefficient=2.0,
                             maximum_interval=timedelta(seconds=100), total_duration=timedelta(seconds=float(os.environ.get("REVERSAL_RETRY_SECONDS", 86400))))
METHOD_TIMEOUT = timedelta(minutes=2)


@dataclass(frozen=True)
class TransferRequest:
    transfer_id: str
    source: str
    destination: str
    product: str
    quantity: int
    note: str = ""


def ref(req: TransferRequest, stage: str) -> str:
    return f"{req.transfer_id}:{stage}"


def rev_ref(req: TransferRequest, stage: str) -> str:
    return f"{req.transfer_id}:{stage}:reversal"


def _opts(retry: RetryPolicy) -> StepOptions:
    return StepOptions(execute_method_timeout=METHOD_TIMEOUT, execute_retry=retry)


# dex:group group-id:check group-label:"Check"
# dex:explanation text:"Refuse the transfer if the source warehouse lacks the units."
class CheckStock(Step[TransferRequest]):
    def get_step_options(self) -> StepOptions:
        return _opts(STAGE_RETRY).on_execute_failure_proceed_to(MarkFailedBeforeChanges)

    def execute(self, context: Context, input: TransferRequest) -> StepDecision:
        if input.quantity <= 0 or input.source == input.destination:
            return _refuse(context, "quantity must be positive and warehouses must differ")
        units = wh.get_stock(input.source, input.product)
        if units < input.quantity:
            return _refuse(context, f"insufficient stock: {units} available, {input.quantity} requested")
        STAGE.set(context, "checked")
        return go_to(WriteDispatchNote, input)


def _refuse(context: Context, reason: str) -> StepDecision:
    STATUS.set(context, REFUSED)
    STAGE.set(context, "refused")
    DETAIL.set(context, reason)
    return graceful_complete(REFUSED)


# dex:group group-id:stages group-label:"Transfer stages"
# dex:explanation text:"Write the dispatch note in the source ledger."
class WriteDispatchNote(Step[TransferRequest]):
    def get_step_options(self) -> StepOptions:
        return _opts(STAGE_RETRY).on_execute_failure_proceed_to(BeginReversal)

    def execute(self, context: Context, input: TransferRequest) -> StepDecision:
        wh.write_ledger_note(ref(input, "dispatch_note"), input.transfer_id, input.source,
                             "dispatch", input.product, input.quantity, input.note)
        STAGE.set(context, "dispatch_note")
        return go_to(RemoveUnits, input)


# dex:group group-id:stages group-label:"Transfer stages"
# dex:explanation text:"Remove the units from the source warehouse."
class RemoveUnits(Step[TransferRequest]):
    def get_step_options(self) -> StepOptions:
        return _opts(STAGE_RETRY).on_execute_failure_proceed_to(BeginReversal)

    def execute(self, context: Context, input: TransferRequest) -> StepDecision:
        wh.remove_units(ref(input, "remove_units"), input.transfer_id, input.source,
                        input.product, input.quantity)
        STAGE.set(context, "remove_units")
        return go_to(WriteArrivalNote, input)


# dex:group group-id:stages group-label:"Transfer stages"
# dex:explanation text:"Write the arrival note in the destination ledger."
class WriteArrivalNote(Step[TransferRequest]):
    def get_step_options(self) -> StepOptions:
        return _opts(STAGE_RETRY).on_execute_failure_proceed_to(BeginReversal)

    def execute(self, context: Context, input: TransferRequest) -> StepDecision:
        wh.write_ledger_note(ref(input, "arrival_note"), input.transfer_id, input.destination,
                             "arrival", input.product, input.quantity, input.note)
        STAGE.set(context, "arrival_note")
        return go_to(AddUnits, input)


# dex:group group-id:stages group-label:"Transfer stages"
# dex:explanation text:"Add the units to the destination warehouse."
class AddUnits(Step[TransferRequest]):
    def get_step_options(self) -> StepOptions:
        return _opts(STAGE_RETRY).on_execute_failure_proceed_to(BeginReversal)

    def execute(self, context: Context, input: TransferRequest) -> StepDecision:
        wh.add_units(ref(input, "add_units"), input.transfer_id, input.destination,
                     input.product, input.quantity)
        STAGE.set(context, "add_units")
        STATUS.set(context, COMPLETED)
        DETAIL.set(context, "transfer completed")
        return graceful_complete(COMPLETED)


# dex:group group-id:recovery group-label:"Recovery"
# dex:explanation text:"A stage kept failing; show that the transfer is being reversed."
class BeginReversal(Step[TransferRequest]):
    def execute(self, context: Context, input: TransferRequest) -> StepDecision:
        STAGE.set(context, "reversing")
        DETAIL.set(context, "a stage failed for an hour; reversing completed stages")
        return go_to(ReverseStages, input)


# dex:group group-id:recovery group-label:"Recovery"
# dex:explanation text:"Reverse all four stages, newest first, then mark the transfer failed."
class ReverseStages(Step[TransferRequest]):
    def get_step_options(self) -> StepOptions:
        return _opts(REVERSAL_RETRY).on_execute_failure_proceed_to(MarkReversalIncomplete)

    def execute(self, context: Context, input: TransferRequest) -> StepDecision:
        # A stage that timed out may have been applied, so every stage is reversed;
        # a never-applied operation is a no-op at the warehouse. Each reversal is
        # idempotent through its own reference.
        for stage in reversed(STAGES):
            wh.reverse(rev_ref(input, stage), ref(input, stage), input.transfer_id)
        STATUS.set(context, FAILED)
        STAGE.set(context, "reversed")
        DETAIL.set(context, "a stage failed for an hour; all stages reversed")
        return graceful_complete(FAILED)


# dex:group group-id:recovery group-label:"Recovery"
# dex:explanation text:"Nothing changed yet and the stock check never answered; mark failed."
class MarkFailedBeforeChanges(Step[TransferRequest]):
    def execute(self, context: Context, input: TransferRequest) -> StepDecision:
        STATUS.set(context, FAILED)
        STAGE.set(context, "not_started")
        DETAIL.set(context, "stock check unavailable for an hour; nothing was changed")
        return graceful_complete(FAILED)


# dex:group group-id:recovery group-label:"Recovery"
# dex:explanation text:"Reversal still failing after a day; mark failed and flag for manual repair."
class MarkReversalIncomplete(Step[TransferRequest]):
    def execute(self, context: Context, input: TransferRequest) -> StepDecision:
        STATUS.set(context, FAILED)
        STAGE.set(context, "reversal_incomplete")
        DETAIL.set(context, "reversal could not be completed within a day; manual repair needed")
        return graceful_complete(FAILED)


class StockTransferFlow(Flow[TransferRequest]):
    def __init__(self) -> None:
        self.check_stock = CheckStock()
        self.write_dispatch_note = WriteDispatchNote()
        self.remove_units = RemoveUnits()
        self.write_arrival_note = WriteArrivalNote()
        self.add_units = AddUnits()
        self.begin_reversal = BeginReversal()
        self.reverse_stages = ReverseStages()
        self.mark_failed_before_changes = MarkFailedBeforeChanges()
        self.mark_reversal_incomplete = MarkReversalIncomplete()

    def get_steps(self) -> StepList[TransferRequest]:
        return StepList.start_step(self.check_stock).other_steps(
            self.write_dispatch_note, self.remove_units, self.write_arrival_note, self.add_units,
            self.begin_reversal, self.reverse_stages, self.mark_failed_before_changes,
            self.mark_reversal_incomplete)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATUS, STAGE, DETAIL)
