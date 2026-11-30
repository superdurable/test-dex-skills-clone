from dataclasses import dataclass
from datetime import timedelta

from dex import (Attribute, Context, Flow, PersistenceSchema, RetryPolicy, Step,
                 StepDecision, StepList, StepOptions, go_to, graceful_complete)


@dataclass(frozen=True)
class Transfer:
    product: str
    source: str
    destination: str
    quantity: int
    note: str = ""


STATUS = Attribute("status", str)
DETAIL = Attribute("detail", str)

# Fixed-result stand-ins. A real implementation must implement the contract in
# README.md, including atomic stock admission and conditional, fenced reversal.
def available_units(warehouse: str, product: str) -> int:
    return 100


def apply_operation(reference: str, operation: str, transfer: Transfer) -> None:
    pass


def reverse_operation(reference: str, forward_reference: str, operation: str, transfer: Transfer) -> None:
    pass


def reference(context: Context, operation: str) -> str:
    return f"{context.flow_id}/{operation}"


def options(duration: timedelta) -> StepOptions:
    return StepOptions(execute_method_timeout=timedelta(seconds=10),
                       heartbeat_timeout=timedelta(seconds=10),
                       execute_retry=RetryPolicy(initial_interval=timedelta(seconds=1),
                                                 maximum_interval=timedelta(seconds=30),
                                                 backoff_coefficient=2,
                                                 total_duration=duration))


# dex:group group-id:admission group-label:"Admission"
# dex:explanation text:"Validate the transfer and check source stock."
class CheckStock(Step[Transfer]):
    def get_step_options(self) -> StepOptions:
        return options(timedelta(hours=1)).on_execute_failure_proceed_to(RefuseUnavailable)

    def execute(self, context: Context, input: Transfer) -> StepDecision:
        STATUS.set(context, "in progress")
        if (not input.product or not input.source or not input.destination or
                input.source == input.destination or input.quantity <= 0):
            STATUS.set(context, "refused")
            DETAIL.set(context, "Invalid transfer")
            return graceful_complete("refused")
        if available_units(input.source, input.product) < input.quantity:
            STATUS.set(context, "refused")
            DETAIL.set(context, "Insufficient stock")
            return graceful_complete("refused")
        return go_to(WriteDispatch, input)


# dex:group group-id:transfer group-label:"Transfer"
# dex:explanation text:"Write the source dispatch note."
class WriteDispatch(Step[Transfer]):
    def get_step_options(self) -> StepOptions:
        return options(timedelta(hours=1)).on_execute_failure_proceed_to(UndoDispatch)

    def execute(self, context: Context, input: Transfer) -> StepDecision:
        apply_operation(reference(context, "dispatch"), "dispatch", input)
        return go_to(RemoveStock, input)


# dex:group group-id:transfer group-label:"Transfer"
# dex:explanation text:"Remove the units from the source."
class RemoveStock(Step[Transfer]):
    def get_step_options(self) -> StepOptions:
        return options(timedelta(hours=1)).on_execute_failure_proceed_to(UndoRemoval)

    def execute(self, context: Context, input: Transfer) -> StepDecision:
        apply_operation(reference(context, "remove"), "remove", input)
        return go_to(WriteArrival, input)


# dex:group group-id:transfer group-label:"Transfer"
# dex:explanation text:"Write the destination arrival note."
class WriteArrival(Step[Transfer]):
    def get_step_options(self) -> StepOptions:
        return options(timedelta(hours=1)).on_execute_failure_proceed_to(UndoArrival)

    def execute(self, context: Context, input: Transfer) -> StepDecision:
        apply_operation(reference(context, "arrival"), "arrival", input)
        return go_to(AddStock, input)


# dex:group group-id:transfer group-label:"Transfer"
# dex:explanation text:"Add the units to the destination."
class AddStock(Step[Transfer]):
    def get_step_options(self) -> StepOptions:
        return options(timedelta(hours=1)).on_execute_failure_proceed_to(UndoAddition)

    def execute(self, context: Context, input: Transfer) -> StepDecision:
        apply_operation(reference(context, "add"), "add", input)
        STATUS.set(context, "completed")
        return graceful_complete("completed")


def undo(context: Context, input: Transfer, operation: str) -> None:
    reverse_operation(reference(context, "undo-" + operation), reference(context, operation), operation, input)


# dex:group group-id:recovery group-label:"Recovery"
# dex:explanation text:"Reverse a possibly applied destination addition."
class UndoAddition(Step[Transfer]):
    def get_step_options(self) -> StepOptions:
        return options(timedelta(days=1)).on_execute_failure_proceed_to(RecoveryExhausted)
    def execute(self, context: Context, input: Transfer) -> StepDecision:
        undo(context, input, "add")
        return go_to(UndoArrival, input)


# dex:group group-id:recovery group-label:"Recovery"
# dex:explanation text:"Reverse a possibly applied arrival note."
class UndoArrival(Step[Transfer]):
    def get_step_options(self) -> StepOptions:
        return options(timedelta(days=1)).on_execute_failure_proceed_to(RecoveryExhausted)
    def execute(self, context: Context, input: Transfer) -> StepDecision:
        undo(context, input, "arrival")
        return go_to(UndoRemoval, input)


# dex:group group-id:recovery group-label:"Recovery"
# dex:explanation text:"Restore a possibly removed quantity."
class UndoRemoval(Step[Transfer]):
    def get_step_options(self) -> StepOptions:
        return options(timedelta(days=1)).on_execute_failure_proceed_to(RecoveryExhausted)
    def execute(self, context: Context, input: Transfer) -> StepDecision:
        undo(context, input, "remove")
        return go_to(UndoDispatch, input)


# dex:group group-id:recovery group-label:"Recovery"
# dex:explanation text:"Reverse a possibly applied dispatch note."
class UndoDispatch(Step[Transfer]):
    def get_step_options(self) -> StepOptions:
        return options(timedelta(days=1)).on_execute_failure_proceed_to(RecoveryExhausted)
    def execute(self, context: Context, input: Transfer) -> StepDecision:
        undo(context, input, "dispatch")
        STATUS.set(context, "failed")
        DETAIL.set(context, "Transfer reversed")
        return graceful_complete("failed")


# dex:group group-id:recovery group-label:"Recovery"
# dex:explanation text:"Record that the source could not be checked."
class RefuseUnavailable(Step[Transfer]):
    def execute(self, context: Context, input: Transfer) -> StepDecision:
        STATUS.set(context, "failed")
        DETAIL.set(context, "Stock check unavailable")
        return graceful_complete("failed")


# dex:group group-id:recovery group-label:"Recovery"
# dex:explanation text:"Record that reversal needs operator attention."
class RecoveryExhausted(Step[Transfer]):
    def execute(self, context: Context, input: Transfer) -> StepDecision:
        STATUS.set(context, "failed")
        DETAIL.set(context, "Reversal incomplete; operator intervention required")
        return graceful_complete("failed")


class StockTransfer(Flow[Transfer]):
    def __init__(self) -> None:
        self.check = CheckStock()
        self.dispatch = WriteDispatch()
        self.remove = RemoveStock()
        self.arrival = WriteArrival()
        self.add = AddStock()
        self.undo_add = UndoAddition()
        self.undo_arrival = UndoArrival()
        self.undo_remove = UndoRemoval()
        self.undo_dispatch = UndoDispatch()
        self.unavailable = RefuseUnavailable()
        self.exhausted = RecoveryExhausted()

    def get_steps(self) -> StepList[Transfer]:
        return StepList.start_step(self.check).other_steps(self.dispatch, self.remove, self.arrival, self.add, self.undo_add, self.undo_arrival, self.undo_remove, self.undo_dispatch, self.unavailable, self.exhausted)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATUS, DETAIL)
