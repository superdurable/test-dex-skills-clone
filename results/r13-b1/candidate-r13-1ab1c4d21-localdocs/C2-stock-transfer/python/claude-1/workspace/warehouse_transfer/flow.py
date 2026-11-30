"""TransferFlow: one durable run per stock transfer (Flow ID = transfer ID)."""
import os
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    Attribute, Context, Flow, PersistenceSchema, RetryPolicy, Step, StepDecision,
    StepList, StepOptions, force_fail, graceful_complete, go_to,
)

from . import warehouse_api as wh

STATUS = Attribute("transfer-status", str)   # in_progress | completed | refused | failed
STAGE = Attribute("transfer-stage", str)     # last stage finished / what is happening
DETAIL = Attribute("transfer-detail", str)   # human-readable reason

# Spec: 1 hour per stage, 1 day for reversal. Env overrides exist only for testing.
STAGE_RETRY_WINDOW = timedelta(seconds=int(os.environ.get('STAGE_RETRY_SECONDS', 3600)))
REVERSAL_RETRY_WINDOW = timedelta(seconds=int(os.environ.get('REVERSAL_RETRY_SECONDS', 86400)))
CALL_TIMEOUT = timedelta(minutes=2)

DISPATCH, REMOVE, ARRIVAL, ADD = "dispatch-note", "remove-units", "arrival-note", "add-units"
STAGES_IN_ORDER = (DISPATCH, REMOVE, ARRIVAL, ADD)


@dataclass(frozen=True)
class Transfer:
    transfer_id: str
    product: str
    source: str
    destination: str
    quantity: int
    note: str = ""


def ref(t: Transfer, stage: str) -> str:
    # Stable across retries, overlapping attempts, and time travel: derived from business data.
    return f"{t.transfer_id}:{stage}"


def rev_ref(t: Transfer, stage: str) -> str:
    return f"{t.transfer_id}:reverse:{stage}"


def _opts(window: timedelta) -> StepOptions:
    return StepOptions(
        execute_method_timeout=CALL_TIMEOUT,
        execute_retry=RetryPolicy(total_duration=window),
    )


# dex:group group-id:check group-label:"Check"
# dex:explanation text:"Refuse the transfer unless the source warehouse has enough units."
class CheckStock(Step[Transfer]):
    def get_step_options(self) -> StepOptions:
        return _opts(STAGE_RETRY_WINDOW).on_execute_failure_proceed_to(FailWithoutChanges)

    def execute(self, context: Context, input: Transfer) -> StepDecision:
        if input.quantity <= 0 or input.source == input.destination:
            return _refuse(context, "quantity must be positive and warehouses must differ")
        units = wh.get_stock(input.source, input.product)
        if units < input.quantity:
            return _refuse(context, f"insufficient stock: {units} available, {input.quantity} requested")
        STAGE.set(context, "checked")
        return go_to(WriteDispatchNote, input)


def _refuse(context: Context, why: str) -> StepDecision:
    STATUS.set(context, "refused")
    DETAIL.set(context, why)
    return graceful_complete("refused")


# dex:group group-id:transfer group-label:"Transfer"
# dex:explanation text:"Write the dispatch note in the source ledger."
class WriteDispatchNote(Step[Transfer]):
    def get_step_options(self) -> StepOptions:
        return _opts(STAGE_RETRY_WINDOW).on_execute_failure_proceed_to(Compensate)

    def execute(self, context: Context, input: Transfer) -> StepDecision:
        wh.write_note(ref(input, DISPATCH), input.transfer_id, input.source, "dispatch",
                      input.product, input.quantity, input.note)
        STAGE.set(context, DISPATCH)
        return go_to(RemoveFromSource, input)


# dex:group group-id:transfer group-label:"Transfer"
# dex:explanation text:"Remove the units from the source warehouse."
class RemoveFromSource(Step[Transfer]):
    def get_step_options(self) -> StepOptions:
        return _opts(STAGE_RETRY_WINDOW).on_execute_failure_proceed_to(Compensate)

    def execute(self, context: Context, input: Transfer) -> StepDecision:
        wh.remove_units(ref(input, REMOVE), input.transfer_id, input.source,
                        input.product, input.quantity)
        STAGE.set(context, REMOVE)
        return go_to(WriteArrivalNote, input)


# dex:group group-id:transfer group-label:"Transfer"
# dex:explanation text:"Write the arrival note in the destination ledger."
class WriteArrivalNote(Step[Transfer]):
    def get_step_options(self) -> StepOptions:
        return _opts(STAGE_RETRY_WINDOW).on_execute_failure_proceed_to(Compensate)

    def execute(self, context: Context, input: Transfer) -> StepDecision:
        wh.write_note(ref(input, ARRIVAL), input.transfer_id, input.destination, "arrival",
                      input.product, input.quantity, input.note)
        STAGE.set(context, ARRIVAL)
        return go_to(AddToDestination, input)


# dex:group group-id:transfer group-label:"Transfer"
# dex:explanation text:"Add the units to the destination warehouse."
class AddToDestination(Step[Transfer]):
    def get_step_options(self) -> StepOptions:
        return _opts(STAGE_RETRY_WINDOW).on_execute_failure_proceed_to(Compensate)

    def execute(self, context: Context, input: Transfer) -> StepDecision:
        wh.add_units(ref(input, ADD), input.transfer_id, input.destination,
                     input.product, input.quantity)
        STAGE.set(context, ADD)
        STATUS.set(context, "completed")
        return graceful_complete("completed")


# dex:group group-id:recovery group-label:"Recovery"
# dex:explanation text:"Nothing was changed yet; mark the transfer failed."
class FailWithoutChanges(Step[Transfer]):
    def execute(self, context: Context, input: Transfer) -> StepDecision:
        STATUS.set(context, "failed")
        DETAIL.set(context, "warehouse system unavailable; nothing was changed")
        return force_fail("warehouse unavailable before any change")


# dex:group group-id:recovery group-label:"Recovery"
# dex:explanation text:"Reverse every stage, last to first; reversing an unapplied stage is a no-op."
class Compensate(Step[Transfer]):
    def get_step_options(self) -> StepOptions:
        return _opts(REVERSAL_RETRY_WINDOW).on_execute_failure_proceed_to(ReversalIncomplete)

    def execute(self, context: Context, input: Transfer) -> StepDecision:
        # A timed-out attempt may have applied its change, so reverse all four stages.
        # Each reversal has its own stable reference, so repeats apply once.
        for stage in reversed(STAGES_IN_ORDER):
            wh.reverse(rev_ref(input, stage), ref(input, stage), input.transfer_id)
        STATUS.set(context, "failed")
        STAGE.set(context, "reversed")
        DETAIL.set(context, "a stage kept failing for 1 hour; all stages were reversed")
        return force_fail("transfer failed and was reversed")


# dex:group group-id:recovery group-label:"Recovery"
# dex:explanation text:"Reversal did not finish within a day; mark failed for manual attention."
class ReversalIncomplete(Step[Transfer]):
    def execute(self, context: Context, input: Transfer) -> StepDecision:
        STATUS.set(context, "failed")
        STAGE.set(context, "reversal-incomplete")
        DETAIL.set(context, "reversal could not be completed within 1 day; manual reconciliation needed")
        return force_fail("reversal incomplete")


class TransferFlow(Flow[Transfer]):
    def __init__(self) -> None:
        self.check = CheckStock()
        self.dispatch = WriteDispatchNote()
        self.remove = RemoveFromSource()
        self.arrival = WriteArrivalNote()
        self.add = AddToDestination()
        self.fail_clean = FailWithoutChanges()
        self.compensate = Compensate()
        self.incomplete = ReversalIncomplete()

    def get_steps(self) -> StepList[Transfer]:
        return StepList.start_step(self.check).other_steps(
            self.dispatch, self.remove, self.arrival, self.add,
            self.fail_clean, self.compensate, self.incomplete)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATUS, STAGE, DETAIL)
