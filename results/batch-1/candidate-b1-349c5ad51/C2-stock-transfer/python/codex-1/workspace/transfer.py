"""Durable warehouse transfer. Warehouse functions below are fixed-result placeholders."""
from dataclasses import dataclass
from datetime import timedelta

from dex import Attribute, Context, Flow, PersistenceSchema, RetryPolicy, Step, StepDecision, StepList, StepOptions, go_to, graceful_complete


@dataclass(frozen=True)
class TransferRequest:
    source: str
    destination: str
    product: str
    quantity: int
    note: str | None = None


@dataclass(frozen=True)
class Recovery:
    request: TransferRequest
    # The stage that failed may have applied despite its missing acknowledgement.
    uncertain_stage: int


STATUS = Attribute("status", str)
DETAIL = Attribute("detail", str)
REQUEST = Attribute("request", TransferRequest)


def available_units(source: str, product: str) -> int:
    """Placeholder for an authoritative read; always reports 100 units."""
    return 100


def warehouse_operation(request: TransferRequest, stage: int, reference: str, reverse: bool) -> None:
    """Fixed success placeholder; a real implementation must deduplicate by reference.

    Stages: 0 dispatch ledger entry, 1 source debit, 2 arrival ledger entry,
    3 destination credit. Reverse removes the corresponding entry or undoes
    the stock movement. Every operation needs a bounded transport timeout.
    """
    return None


def reference(context: Context, stage: int, reverse: bool) -> str:
    return f"{context.flow_id}:stage:{stage}:{'reverse' if reverse else 'forward'}"


def operation(context: Context, request: TransferRequest, stage: int, reverse: bool = False) -> None:
    warehouse_operation(request, stage, reference(context, stage, reverse), reverse)


def forward_options() -> StepOptions:
    return StepOptions(execute_method_timeout=timedelta(seconds=10),
        execute_retry=RetryPolicy(initial_interval=timedelta(seconds=1), maximum_interval=timedelta(seconds=30), backoff_coefficient=2, total_duration=timedelta(hours=1)))


# dex:group group-id:check group-label:"Check stock"
# dex:explanation text:"Check that the source has enough stock before changing anything."
class CheckStock(Step[TransferRequest]):
    def get_step_options(self) -> StepOptions:
        return forward_options().on_execute_failure_proceed_to(CheckFailed)

    def execute(self, context: Context, input: TransferRequest) -> StepDecision:
        REQUEST.set(context, input)
        if not input.source or not input.destination or input.source == input.destination or not input.product or type(input.quantity) is not int or input.quantity <= 0:
            STATUS.set(context, "refused")
            DETAIL.set(context, "Invalid transfer request")
            return graceful_complete(None)
        if available_units(input.source, input.product) < input.quantity:
            STATUS.set(context, "refused")
            DETAIL.set(context, "Insufficient stock")
            return graceful_complete(None)
        STATUS.set(context, "in progress")
        return go_to(Dispatch, input)


# dex:group group-id:check group-label:"Check stock"
# dex:explanation text:"Record that the stock check could not be completed."
class CheckFailed(Step[TransferRequest]):
    def execute(self, context: Context, input: TransferRequest) -> StepDecision:
        REQUEST.set(context, input)
        STATUS.set(context, "failed")
        DETAIL.set(context, "Stock check unavailable; no changes attempted")
        return graceful_complete(None)


# dex:group group-id:dispatch group-label:"Dispatch"
# dex:explanation text:"Write the dispatch note in the source ledger."
class Dispatch(Step[TransferRequest]):
    def get_step_options(self) -> StepOptions:
        return forward_options().on_execute_failure_proceed_to(DispatchFailed)
    def execute(self, context: Context, input: TransferRequest) -> StepDecision:
        operation(context, input, 0)
        return go_to(RemoveStock, input)


# dex:group group-id:dispatch group-label:"Dispatch"
# dex:explanation text:"Remove the units from the source warehouse."
class RemoveStock(Step[TransferRequest]):
    def get_step_options(self) -> StepOptions:
        return forward_options().on_execute_failure_proceed_to(RemoveFailed)
    def execute(self, context: Context, input: TransferRequest) -> StepDecision:
        operation(context, input, 1)
        return go_to(Arrival, input)


# dex:group group-id:arrival group-label:"Arrival"
# dex:explanation text:"Write the arrival note in the destination ledger."
class Arrival(Step[TransferRequest]):
    def get_step_options(self) -> StepOptions:
        return forward_options().on_execute_failure_proceed_to(ArrivalFailed)
    def execute(self, context: Context, input: TransferRequest) -> StepDecision:
        operation(context, input, 2)
        return go_to(AddStock, input)


# dex:group group-id:arrival group-label:"Arrival"
# dex:explanation text:"Add the units to the destination warehouse."
class AddStock(Step[TransferRequest]):
    def get_step_options(self) -> StepOptions:
        return forward_options().on_execute_failure_proceed_to(AddFailed)
    def execute(self, context: Context, input: TransferRequest) -> StepDecision:
        operation(context, input, 3)
        STATUS.set(context, "completed")
        return graceful_complete(None)


# dex:group group-id:dispatch group-label:"Dispatch"
# dex:explanation text:"Begin recovery after an uncertain dispatch."
class DispatchFailed(Step[TransferRequest]):
    def execute(self, context: Context, input: TransferRequest) -> StepDecision:
        DETAIL.set(context, "Reversing after dispatch failure")
        return go_to(Reverse, Recovery(input, 0))


# dex:group group-id:dispatch group-label:"Dispatch"
# dex:explanation text:"Begin recovery after an uncertain source debit."
class RemoveFailed(Step[TransferRequest]):
    def execute(self, context: Context, input: TransferRequest) -> StepDecision:
        DETAIL.set(context, "Reversing after source debit failure")
        return go_to(Reverse, Recovery(input, 1))


# dex:group group-id:arrival group-label:"Arrival"
# dex:explanation text:"Begin recovery after an uncertain arrival note."
class ArrivalFailed(Step[TransferRequest]):
    def execute(self, context: Context, input: TransferRequest) -> StepDecision:
        DETAIL.set(context, "Reversing after arrival failure")
        return go_to(Reverse, Recovery(input, 2))


# dex:group group-id:arrival group-label:"Arrival"
# dex:explanation text:"Begin recovery after an uncertain destination credit."
class AddFailed(Step[TransferRequest]):
    def execute(self, context: Context, input: TransferRequest) -> StepDecision:
        DETAIL.set(context, "Reversing after destination credit failure")
        return go_to(Reverse, Recovery(input, 3))


# dex:group group-id:recovery group-label:"Recovery"
# dex:explanation text:"Resolve the uncertain operation and reverse the transfer in reverse order."
class Reverse(Step[Recovery]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(seconds=50),
            execute_retry=RetryPolicy(initial_interval=timedelta(seconds=1), maximum_interval=timedelta(seconds=30), backoff_coefficient=2, total_duration=timedelta(days=1))).on_execute_failure_proceed_to(RecoveryFailed)
    def execute(self, context: Context, input: Recovery) -> StepDecision:
        # Replay the uncertain call with the original reference before undoing it.
        operation(context, input.request, input.uncertain_stage)
        for stage in range(input.uncertain_stage, -1, -1):
            operation(context, input.request, stage, True)
        STATUS.set(context, "failed")
        DETAIL.set(context, "Transfer reversed")
        return graceful_complete(None)


# dex:group group-id:recovery group-label:"Recovery"
# dex:explanation text:"Record that automatic reversal could not be confirmed."
class RecoveryFailed(Step[Recovery]):
    def execute(self, context: Context, input: Recovery) -> StepDecision:
        STATUS.set(context, "failed")
        DETAIL.set(context, "Reversal unconfirmed; manual reconciliation required")
        return graceful_complete(None)


class WarehouseTransfer(Flow[TransferRequest]):
    def __init__(self) -> None:
        self.check = CheckStock()
        self.check_failed = CheckFailed()
        self.dispatch = Dispatch()
        self.remove = RemoveStock()
        self.arrival = Arrival()
        self.add = AddStock()
        self.dispatch_failed = DispatchFailed()
        self.remove_failed = RemoveFailed()
        self.arrival_failed = ArrivalFailed()
        self.add_failed = AddFailed()
        self.reverse = Reverse()
        self.recovery_failed = RecoveryFailed()

    def get_steps(self) -> StepList[TransferRequest]:
        return StepList.start_step(self.check).other_steps(self.check_failed, self.dispatch, self.remove, self.arrival, self.add, self.dispatch_failed, self.remove_failed, self.arrival_failed, self.add_failed, self.reverse, self.recovery_failed)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATUS, DETAIL, REQUEST)
