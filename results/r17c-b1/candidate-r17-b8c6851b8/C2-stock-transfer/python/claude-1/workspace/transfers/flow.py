"""Warehouse transfer Flow.

Steps: CheckStock -> DispatchNote -> RemoveUnits -> ArrivalNote -> AddUnits.
Each stage retries for up to 1 hour; on exhaustion a per-stage compensation step reverses the
stage and every earlier one (1 day of retries), then marks the transfer failed.
All warehouse references derive from the transfer id + stage, so repeats are no-ops.
"""
import os
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    Attribute, Context, Flow, PersistenceSchema, RetryPolicy, Step, StepDecision,
    StepList, StepOptions, go_to, graceful_complete,
)

from . import warehouse as wh

IN_PROGRESS, COMPLETED, REFUSED, FAILED = "in_progress", "completed", "refused", "failed"

STATUS = Attribute("transfer-status", str)
DETAIL = Attribute("transfer-detail", str)
STAGE = Attribute("transfer-stage", str)

STAGE_RETRY = timedelta(seconds=float(os.environ.get("STAGE_RETRY_SECONDS", 3600)))  # env override: tests only
REVERSAL_RETRY = timedelta(seconds=float(os.environ.get("REVERSAL_RETRY_SECONDS", 86400)))
STAGES = ["dispatch_note", "remove_units", "arrival_note", "add_units"]


@dataclass(frozen=True)
class TransferRequest:
    transfer_id: str
    product: str
    source: str
    destination: str
    quantity: int
    note: str = ""


def ref(t: TransferRequest, stage: str) -> str:
    return f"{t.transfer_id}:{stage}"


def rev_ref(t: TransferRequest, stage: str) -> str:
    return f"{t.transfer_id}:{stage}:reversal"


def _opts(fail_to) -> StepOptions:
    return StepOptions(
        execute_retry=RetryPolicy(total_duration=STAGE_RETRY),
    ).on_execute_failure_proceed_to(fail_to)


class CheckStock(Step[TransferRequest]):
    def __init__(self, fail_to) -> None:
        self.fail_to = fail_to

    def get_step_options(self) -> StepOptions:
        return _opts(self.fail_to)

    def execute(self, context: Context, input: TransferRequest) -> StepDecision:
        STAGE.set(context, "check_stock")
        if input.quantity <= 0:
            STATUS.set(context, REFUSED)
            DETAIL.set(context, "quantity must be positive")
            return graceful_complete(REFUSED)
        units = wh.get_stock(input.source, input.product)
        if units < input.quantity:
            STATUS.set(context, REFUSED)
            DETAIL.set(context, f"insufficient stock: {units} available, {input.quantity} requested")
            return graceful_complete(REFUSED)
        return go_to(DispatchNote, input)


class DispatchNote(Step[TransferRequest]):
    def __init__(self, fail_to) -> None:
        self.fail_to = fail_to

    def get_step_options(self) -> StepOptions:
        return _opts(self.fail_to)

    def execute(self, context: Context, input: TransferRequest) -> StepDecision:
        STAGE.set(context, "dispatch_note")
        wh.write_note(ref(input, "dispatch_note"), input.transfer_id, input.source, "dispatch",
                      input.product, input.quantity, input.note)
        return go_to(RemoveUnits, input)


class RemoveUnits(Step[TransferRequest]):
    def __init__(self, fail_to) -> None:
        self.fail_to = fail_to

    def get_step_options(self) -> StepOptions:
        return _opts(self.fail_to)

    def execute(self, context: Context, input: TransferRequest) -> StepDecision:
        STAGE.set(context, "remove_units")
        wh.remove_units(ref(input, "remove_units"), input.transfer_id, input.source,
                        input.product, input.quantity)
        return go_to(ArrivalNote, input)


class ArrivalNote(Step[TransferRequest]):
    def __init__(self, fail_to) -> None:
        self.fail_to = fail_to

    def get_step_options(self) -> StepOptions:
        return _opts(self.fail_to)

    def execute(self, context: Context, input: TransferRequest) -> StepDecision:
        STAGE.set(context, "arrival_note")
        wh.write_note(ref(input, "arrival_note"), input.transfer_id, input.destination, "arrival",
                      input.product, input.quantity, input.note)
        return go_to(AddUnits, input)


class AddUnits(Step[TransferRequest]):
    def __init__(self, fail_to) -> None:
        self.fail_to = fail_to

    def get_step_options(self) -> StepOptions:
        return _opts(self.fail_to)

    def execute(self, context: Context, input: TransferRequest) -> StepDecision:
        STAGE.set(context, "add_units")
        wh.add_units(ref(input, "add_units"), input.transfer_id, input.destination,
                     input.product, input.quantity)
        STATUS.set(context, COMPLETED)
        DETAIL.set(context, "transfer completed")
        return graceful_complete(COMPLETED)


class MarkFailed(Step[TransferRequest]):
    """Reached when reversal itself ran out of its 1-day budget."""

    def execute(self, context: Context, input: TransferRequest) -> StepDecision:
        STATUS.set(context, FAILED)
        DETAIL.set(context, "stage failed and reversal did not finish within 1 day; manual reconciliation needed")
        return graceful_complete(FAILED)


class Compensate(Step[TransferRequest]):
    """Reverse stages [0..upto] in reverse order (the failed stage may have been applied
    before a timeout, so it is reversed too; reversing an unapplied op is a no-op)."""

    def __init__(self, name: str, upto: int, fail_to) -> None:
        self.name = name
        self.upto = upto
        self.fail_to = fail_to

    def get_step_type(self) -> str:
        return self.name

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_retry=RetryPolicy(total_duration=REVERSAL_RETRY),
        ).on_execute_failure_proceed_to(self.fail_to)

    def execute(self, context: Context, input: TransferRequest) -> StepDecision:
        for i in range(self.upto, -1, -1):
            stage = STAGES[i]
            wh.reverse(rev_ref(input, stage), ref(input, stage), input.transfer_id)
        STATUS.set(context, FAILED)
        DETAIL.set(context, f"failed at stage {STAGES[self.upto] if self.upto >= 0 else 'check_stock'}; all done stages reversed")
        return graceful_complete(FAILED)


class FailNoChange(Step[TransferRequest]):
    """Stock check never succeeded: nothing was changed."""

    def execute(self, context: Context, input: TransferRequest) -> StepDecision:
        STATUS.set(context, FAILED)
        DETAIL.set(context, "warehouse unavailable during stock check; nothing changed")
        return graceful_complete(FAILED)


class WarehouseTransferFlow(Flow[TransferRequest]):
    def __init__(self) -> None:
        self.mark_failed = MarkFailed()
        self.fail_no_change = FailNoChange()
        self.comp = [Compensate(f"Compensate{i}", i, self.mark_failed) for i in range(4)]
        self.check_stock = CheckStock(self.fail_no_change)
        self.dispatch_note = DispatchNote(self.comp[0])
        self.remove_units = RemoveUnits(self.comp[1])
        self.arrival_note = ArrivalNote(self.comp[2])
        self.add_units = AddUnits(self.comp[3])

    def get_steps(self) -> StepList[TransferRequest]:
        return StepList.start_step(self.check_stock).other_steps(
            self.dispatch_note, self.remove_units, self.arrival_note, self.add_units,
            self.mark_failed, self.fail_no_change, *self.comp)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATUS, DETAIL, STAGE)


TRANSFER_FLOW = WarehouseTransferFlow()
