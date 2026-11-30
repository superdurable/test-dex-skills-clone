"""Durable warehouse transfer. Warehouse functions below are fixed-result stubs."""
from dataclasses import dataclass
from datetime import timedelta
from dex import (Attribute, Context, Flow, PersistenceSchema, RetryPolicy, Step,
                 StepDecision, StepList, StepOptions, go_to, graceful_complete)

STATUS = Attribute('status', str)
DETAIL = Attribute('detail', str)

@dataclass(frozen=True)
class Transfer:
    product: str
    source: str
    destination: str
    quantity: int
    note: str = ''

@dataclass(frozen=True)
class Undo:
    transfer: Transfer
    last_stage: int

# Replace these functions with warehouse calls. A successful repeat of a reference
# must return the original outcome, even after a timeout or worker restart.
def available_units(warehouse: str, product: str) -> int:
    return 100

def warehouse_operation(kind: str, transfer: Transfer, reference: str) -> None:
    return None

FORWARD = ('dispatch_note', 'remove_stock', 'arrival_note', 'add_stock')
REVERSE = ('delete_dispatch_note', 'restore_stock', 'delete_arrival_note', 'remove_arrived_stock')

def reference(context: Context, stage: int, reverse: bool = False) -> str:
    return f'{context.flow_id}:transfer:{stage}:{"undo" if reverse else "apply"}'

def options(target: type, duration: timedelta) -> StepOptions:
    return StepOptions(execute_method_timeout=timedelta(seconds=30),
        execute_retry=RetryPolicy(initial_interval=timedelta(seconds=1),
            backoff_coefficient=2, maximum_interval=timedelta(seconds=30),
            total_duration=duration)).on_execute_failure_proceed_to(target)

class CheckStock(Step[Transfer]):
    def get_step_options(self) -> StepOptions:
        return options(CheckFailed, timedelta(hours=1))
    def execute(self, context: Context, input: Transfer) -> StepDecision:
        if available_units(input.source, input.product) < input.quantity:
            STATUS.set(context, 'refused')
            DETAIL.set(context, 'Insufficient stock')
            return graceful_complete(None)
        return go_to(Dispatch, input)

class CheckFailed(Step[Transfer]):
    def execute(self, context: Context, input: Transfer) -> StepDecision:
        STATUS.set(context, 'failed')
        DETAIL.set(context, 'Stock check could not be completed')
        return graceful_complete(None)

class Dispatch(Step[Transfer]):
    def get_step_options(self) -> StepOptions:
        return options(DispatchFailed, timedelta(hours=1))
    def execute(self, context: Context, input: Transfer) -> StepDecision:
        warehouse_operation(FORWARD[0], input, reference(context, 0))
        return go_to(Remove, input)

class Remove(Step[Transfer]):
    def get_step_options(self) -> StepOptions:
        return options(RemoveFailed, timedelta(hours=1))
    def execute(self, context: Context, input: Transfer) -> StepDecision:
        warehouse_operation(FORWARD[1], input, reference(context, 1))
        return go_to(Arrival, input)

class Arrival(Step[Transfer]):
    def get_step_options(self) -> StepOptions:
        return options(ArrivalFailed, timedelta(hours=1))
    def execute(self, context: Context, input: Transfer) -> StepDecision:
        warehouse_operation(FORWARD[2], input, reference(context, 2))
        return go_to(Add, input)

class Add(Step[Transfer]):
    def get_step_options(self) -> StepOptions:
        return options(AddFailed, timedelta(hours=1))
    def execute(self, context: Context, input: Transfer) -> StepDecision:
        warehouse_operation(FORWARD[3], input, reference(context, 3))
        STATUS.set(context, 'completed')
        return graceful_complete(None)

class DispatchFailed(Step[Transfer]):
    def execute(self, context: Context, input: Transfer) -> StepDecision:
        DETAIL.set(context, 'Reversing after dispatch failure')
        return go_to(Rollback, Undo(input, 0))

class RemoveFailed(Step[Transfer]):
    def execute(self, context: Context, input: Transfer) -> StepDecision:
        DETAIL.set(context, 'Reversing after source stock failure')
        return go_to(Rollback, Undo(input, 1))

class ArrivalFailed(Step[Transfer]):
    def execute(self, context: Context, input: Transfer) -> StepDecision:
        DETAIL.set(context, 'Reversing after arrival failure')
        return go_to(Rollback, Undo(input, 2))

class AddFailed(Step[Transfer]):
    def execute(self, context: Context, input: Transfer) -> StepDecision:
        DETAIL.set(context, 'Reversing after destination stock failure')
        return go_to(Rollback, Undo(input, 3))

class Rollback(Step[Undo]):
    def get_step_options(self) -> StepOptions:
        return options(RollbackFailed, timedelta(days=1))
    def execute(self, context: Context, input: Undo) -> StepDecision:
        # A failed call may have succeeded. Resolve it by replaying the same
        # operation and reference before undoing it. All retries use the same
        # references, including those for already completed reversals.
        i = input.last_stage
        warehouse_operation(FORWARD[i], input.transfer, reference(context, i))
        for i in range(i, -1, -1):
            warehouse_operation(REVERSE[i], input.transfer, reference(context, i, True))
        STATUS.set(context, 'failed')
        DETAIL.set(context, 'Transfer reversed')
        return graceful_complete(None)

class RollbackFailed(Step[Undo]):
    def execute(self, context: Context, input: Undo) -> StepDecision:
        STATUS.set(context, 'failed')
        DETAIL.set(context, 'Reversal incomplete; manual reconciliation required')
        return graceful_complete(None)

class WarehouseTransfer(Flow[Transfer]):
    def __init__(self) -> None:
        self.check = CheckStock()
        self.steps = (CheckFailed(), Dispatch(), Remove(), Arrival(), Add(),
                      DispatchFailed(), RemoveFailed(), ArrivalFailed(), AddFailed(),
                      Rollback(), RollbackFailed())
    def get_steps(self) -> StepList[Transfer]:
        return StepList.start_step(self.check).other_steps(*self.steps)
    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATUS, DETAIL)
