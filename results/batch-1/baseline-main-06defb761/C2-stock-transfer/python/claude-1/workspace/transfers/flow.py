from dataclasses import dataclass
from datetime import timedelta

from dex import (
    AsyncContext,
    Attribute,
    Context,
    Flow,
    PersistenceSchema,
    RetryPolicy,
    Step,
    StepAttemptProgress,
    StepDecision,
    StepList,
    StepOptions,
    go_to,
    graceful_complete,
)

from transfers.warehouse import WarehouseService

# Staff-visible states.
IN_PROGRESS = "in_progress"
COMPLETED = "completed"
REFUSED = "refused"
FAILED = "failed"

STAGES = ("dispatch_note", "remove_units", "arrival_note", "add_units")


@dataclass(frozen=True)
class TransferRequest:
    transfer_id: str
    product: str
    source: str
    destination: str
    quantity: int
    note: str = ""


@dataclass(frozen=True)
class TransferPolicy:
    attempt_timeout: timedelta = timedelta(minutes=2)
    stage_retry_window: timedelta = timedelta(hours=1)
    reversal_attempt_timeout: timedelta = timedelta(minutes=10)
    reversal_retry_window: timedelta = timedelta(days=1)
    first_retry: timedelta = timedelta(seconds=1)
    longest_retry: timedelta = timedelta(minutes=1)


TRANSFER_STATUS = Attribute("transfer-status", str)
TRANSFER_DETAIL = Attribute("transfer-detail", str)
# Number of stages whose effect is committed (in order of STAGES).
STAGES_DONE = Attribute("transfer-stages-done", int)


def ref(request: TransferRequest, name: str) -> str:
    return f"{request.transfer_id}:{name}"


def _retry(policy: TransferPolicy, window: timedelta) -> RetryPolicy:
    return RetryPolicy(
        initial_interval=policy.first_retry,
        backoff_coefficient=2.0,
        maximum_interval=policy.longest_retry,
        total_duration=window,
    )


def _stage_options(policy: TransferPolicy) -> StepOptions:
    return StepOptions(
        execute_method_timeout=policy.attempt_timeout,
        execute_retry=_retry(policy, policy.stage_retry_window),
    ).on_execute_failure_proceed_to(RollBackTransfer)


class _WarehouseStep(Step[TransferRequest]):
    def __init__(self, warehouse: WarehouseService, policy: TransferPolicy) -> None:
        self.warehouse = warehouse
        self.policy = policy

    def get_step_options(self) -> StepOptions:
        return _stage_options(self.policy)


# dex:group group-id:check group-label:"Check stock"
# dex:explanation text:"Refuse the transfer, changing nothing, if the source lacks the units."
class CheckSourceStock(_WarehouseStep):
    def get_step_options(self) -> StepOptions:
        # Nothing has changed yet, so a failure here needs no reversal.
        return StepOptions(
            execute_method_timeout=self.policy.attempt_timeout,
            execute_retry=_retry(self.policy, self.policy.stage_retry_window),
        ).on_execute_failure_proceed_to(FailWithoutChanges)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: TransferRequest
    ) -> StepDecision:
        if input.quantity <= 0 or input.source == input.destination:
            return _refuse(context, "invalid transfer: quantity must be positive and warehouses differ")
        available = await self.warehouse.get_stock(input.source, input.product)
        if available < input.quantity:
            return _refuse(
                context,
                f"source has {available} units of {input.product}, {input.quantity} requested",
            )
        return go_to(WriteDispatchNote, input)


def _refuse(context: AsyncContext, reason: str) -> StepDecision:
    TRANSFER_STATUS.set(context, REFUSED)
    TRANSFER_DETAIL.set(context, reason)
    return graceful_complete(REFUSED)


# dex:group group-id:stages group-label:"Transfer stages"
# dex:explanation text:"Write the dispatch note in the source warehouse ledger."
class WriteDispatchNote(_WarehouseStep):
    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: TransferRequest
    ) -> StepDecision:
        await self.warehouse.write_ledger_note(
            input.source,
            ref(input, "dispatch_note"),
            f"dispatch {input.quantity} x {input.product} to {input.destination}. {input.note}".strip(),
        )
        STAGES_DONE.set(context, 1)
        return go_to(RemoveFromSource, input)


# dex:group group-id:stages group-label:"Transfer stages"
# dex:explanation text:"Remove the units from the source warehouse."
class RemoveFromSource(_WarehouseStep):
    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: TransferRequest
    ) -> StepDecision:
        change = await self.warehouse.change_stock(
            input.source, input.product, -input.quantity, ref(input, "remove_units")
        )
        if not change.applied:
            TRANSFER_DETAIL.set(context, f"source rejected removal: {change.reason}")
            return go_to(RollBackTransfer, input)
        STAGES_DONE.set(context, 2)
        return go_to(WriteArrivalNote, input)


# dex:group group-id:stages group-label:"Transfer stages"
# dex:explanation text:"Write the arrival note in the destination warehouse ledger."
class WriteArrivalNote(_WarehouseStep):
    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: TransferRequest
    ) -> StepDecision:
        await self.warehouse.write_ledger_note(
            input.destination,
            ref(input, "arrival_note"),
            f"arrival {input.quantity} x {input.product} from {input.source}. {input.note}".strip(),
        )
        STAGES_DONE.set(context, 3)
        return go_to(AddToDestination, input)


# dex:group group-id:stages group-label:"Transfer stages"
# dex:explanation text:"Add the units to the destination warehouse and complete the transfer."
class AddToDestination(_WarehouseStep):
    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: TransferRequest
    ) -> StepDecision:
        change = await self.warehouse.change_stock(
            input.destination, input.product, input.quantity, ref(input, "add_units")
        )
        if not change.applied:
            TRANSFER_DETAIL.set(context, f"destination rejected addition: {change.reason}")
            return go_to(RollBackTransfer, input)
        STAGES_DONE.set(context, 4)
        TRANSFER_STATUS.set(context, COMPLETED)
        return graceful_complete(COMPLETED)


# dex:group group-id:recovery group-label:"Recovery"
# dex:explanation text:"Reverse every stage already done, newest first, then mark the transfer failed."
class RollBackTransfer(_WarehouseStep):
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=self.policy.reversal_attempt_timeout,
            execute_retry=_retry(self.policy, self.policy.reversal_retry_window),
        ).on_execute_failure_proceed_to(MarkReversalIncomplete)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: TransferRequest
    ) -> StepDecision:
        done = STAGES_DONE.get(context)
        detail = TRANSFER_DETAIL.get(context)
        failure = context.recovery_error
        if failure is not None:
            detail = f"stage failed after retries: {failure.detail}"
            # The stage that ran out of retries may have been applied even
            # though its answer never arrived, so reverse it too.
            if failure.attempt_progress is not StepAttemptProgress.NOT_STARTED and done < len(STAGES):
                done += 1
        for index in range(done - 1, -1, -1):
            stage = STAGES[index]
            warehouse = input.source if index < 2 else input.destination
            await self.warehouse.reverse_operation(
                warehouse, ref(input, stage), ref(input, f"{stage}:reverse")
            )
        TRANSFER_STATUS.set(context, FAILED)
        TRANSFER_DETAIL.set(context, f"{detail}; all completed stages reversed")
        return graceful_complete(FAILED)


# dex:group group-id:recovery group-label:"Recovery"
# dex:explanation text:"Mark the transfer failed when the stock check never succeeded; nothing changed."
class FailWithoutChanges(Step[TransferRequest]):
    def execute(self, context: Context, input: TransferRequest) -> StepDecision:
        TRANSFER_STATUS.set(context, FAILED)
        TRANSFER_DETAIL.set(context, "warehouse system unavailable; nothing was changed")
        return graceful_complete(FAILED)


# dex:group group-id:recovery group-label:"Recovery"
# dex:explanation text:"Mark the transfer failed when reversal could not finish; staff must correct stock."
class MarkReversalIncomplete(Step[TransferRequest]):
    def execute(self, context: Context, input: TransferRequest) -> StepDecision:
        TRANSFER_STATUS.set(context, FAILED)
        TRANSFER_DETAIL.set(
            context, "reversal did not finish in time; stock and ledgers need manual correction"
        )
        return graceful_complete(FAILED)


class WarehouseTransferFlow(Flow[TransferRequest]):
    def __init__(self, warehouse: WarehouseService, policy: TransferPolicy | None = None) -> None:
        policy = policy or TransferPolicy()
        self.check = CheckSourceStock(warehouse, policy)
        self.dispatch = WriteDispatchNote(warehouse, policy)
        self.remove = RemoveFromSource(warehouse, policy)
        self.arrival = WriteArrivalNote(warehouse, policy)
        self.add = AddToDestination(warehouse, policy)
        self.roll_back = RollBackTransfer(warehouse, policy)
        self.fail_plain = FailWithoutChanges()
        self.fail_incomplete = MarkReversalIncomplete()

    def get_steps(self) -> StepList[TransferRequest]:
        return StepList.start_step(self.check).other_steps(
            self.dispatch, self.remove, self.arrival, self.add,
            self.roll_back, self.fail_plain, self.fail_incomplete,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(TRANSFER_STATUS, TRANSFER_DETAIL, STAGES_DONE)
