"""Durable stock-transfer workflow and its committed progress."""

import math
import re
import time
from dataclasses import dataclass, field
from datetime import timedelta

import httpx
from dex import (
    AsyncContext,
    Attribute,
    Context,
    Flow,
    PersistenceSchema,
    RetryPolicy,
    Step,
    StepDecision,
    StepList,
    StepOptions,
    Timer,
    Wait,
    WaitForFailurePolicy,
    force_fail,
    go_to,
    graceful_complete,
    retry_after,
)

from warehouse import Warehouse, operation_reference

STAGE_WINDOW = timedelta(hours=1)
REVERSAL_WINDOW = timedelta(days=1)
REVERSAL_INTERVAL = 30
FORWARD_STAGES = ("dispatch", "remove", "arrival", "add")


@dataclass(frozen=True)
class Transfer:
    source: str
    destination: str
    product: str
    quantity: int
    note: str | None = None

    def __post_init__(self) -> None:
        if any(not isinstance(value, str) or not value.strip()
               for value in (self.source, self.destination, self.product)):
            raise ValueError("Source, destination, and product must be nonempty strings")
        if self.source == self.destination:
            raise ValueError("Source and destination must differ")
        if type(self.quantity) is not int or self.quantity <= 0:
            raise ValueError("Quantity must be a positive integer")
        if self.note is not None and not isinstance(self.note, str):
            raise ValueError("Note must be text")


@dataclass(frozen=True)
class Progress:
    status: str
    stage: str
    detail: str | None = None
    unconfirmed_reversals: list[str] = field(default_factory=list)


@dataclass(frozen=True)
class ReversalWork:
    failed_stage: str
    remaining: list[str]
    deadline: float
    retry_at: float


PROGRESS = Attribute("transfer-progress", Progress)
STAGE_DEADLINE = Attribute("stage-deadline", float)


def validate_transfer_id(transfer_id: str) -> None:
    if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}", transfer_id):
        raise ValueError("Transfer ID must have 1–100 ASCII letters, digits, underscores or hyphens and start with a letter or digit")


def forward_options() -> StepOptions:
    return StepOptions(
        execute_method_timeout=timedelta(seconds=15),
        execute_retry=RetryPolicy(
            total_duration=STAGE_WINDOW,
            maximum_interval=timedelta(seconds=30),
        ),
    )


def enter_stage(context: Context, stage: str) -> None:
    PROGRESS.set(context, Progress("in_progress", stage))
    STAGE_DEADLINE.set(context, time.time() + STAGE_WINDOW.total_seconds())


def require_open_stage(deadline: float) -> None:
    if time.time() >= deadline:
        # A delay outside the retry budget sends an overdue queued attempt to recovery.
        raise retry_after(
            int(STAGE_WINDOW.total_seconds()) + 1,
            TimeoutError("Warehouse stage reached its deadline"),
        )


async def apply_stage(
    warehouse: Warehouse, context: AsyncContext, transfer: Transfer,
    stage: str, site: str, path: str, *, ledger: bool = False,
) -> None:
    deadline = STAGE_DEADLINE.get(context)
    require_open_stage(deadline)
    body: dict[str, str | int] = {
        "reference": operation_reference(context.flow_id, stage),
        "transfer_id": context.flow_id,
        "warehouse": site,
        "product": transfer.product,
        "quantity": transfer.quantity,
    }
    if ledger:
        body["note_type"] = stage
        if transfer.note is not None:
            body["note"] = transfer.note
    await warehouse.apply(path, body, deadline)


# dex:group group-id:validation group-label:"Check stock"
# dex:explanation text:"Read source stock and refuse the transfer if it has too few units."
class CheckStock(Step[Transfer]):
    def __init__(self, warehouse: Warehouse):
        self.warehouse = warehouse

    def get_step_options(self) -> StepOptions:
        return forward_options().on_execute_failure_proceed_to(StockCheckFailed)

    async def execute(self, context: AsyncContext, input: Transfer) -> StepDecision:
        units = await self.warehouse.stock(input.source, input.product)
        if units < input.quantity:
            PROGRESS.set(context, Progress("refused", "check_stock", "Insufficient source stock"))
            return graceful_complete("refused")
        enter_stage(context, "dispatch")
        return go_to(WriteDispatchNote, input)


# dex:group group-id:validation group-label:"Check stock"
# dex:explanation text:"Record that source stock could not be checked."
class StockCheckFailed(Step[Transfer]):
    def execute(self, context: Context, input: Transfer) -> StepDecision:
        detail = "Source stock could not be checked"
        PROGRESS.set(context, Progress("failed", "check_stock", detail))
        return force_fail(detail)


# dex:group group-id:transfer group-label:"Move stock"
# dex:explanation text:"Write the dispatch note in the source ledger."
class WriteDispatchNote(Step[Transfer]):
    def __init__(self, warehouse: Warehouse):
        self.warehouse = warehouse

    def get_step_options(self) -> StepOptions:
        return forward_options().on_execute_failure_proceed_to(BeginReversal)

    async def execute(self, context: AsyncContext, input: Transfer) -> StepDecision:
        await apply_stage(self.warehouse, context, input, "dispatch", input.source,
                          "/warehouse/ledger-notes", ledger=True)
        enter_stage(context, "remove")
        return go_to(RemoveSourceStock, input)


# dex:group group-id:transfer group-label:"Move stock"
# dex:explanation text:"Remove the transferred units from source stock."
class RemoveSourceStock(Step[Transfer]):
    def __init__(self, warehouse: Warehouse):
        self.warehouse = warehouse

    def get_step_options(self) -> StepOptions:
        return forward_options().on_execute_failure_proceed_to(BeginReversal)

    async def execute(self, context: AsyncContext, input: Transfer) -> StepDecision:
        await apply_stage(self.warehouse, context, input, "remove", input.source,
                          "/warehouse/stock/removals")
        enter_stage(context, "arrival")
        return go_to(WriteArrivalNote, input)


# dex:group group-id:transfer group-label:"Move stock"
# dex:explanation text:"Write the arrival note in the destination ledger."
class WriteArrivalNote(Step[Transfer]):
    def __init__(self, warehouse: Warehouse):
        self.warehouse = warehouse

    def get_step_options(self) -> StepOptions:
        return forward_options().on_execute_failure_proceed_to(BeginReversal)

    async def execute(self, context: AsyncContext, input: Transfer) -> StepDecision:
        await apply_stage(self.warehouse, context, input, "arrival", input.destination,
                          "/warehouse/ledger-notes", ledger=True)
        enter_stage(context, "add")
        return go_to(AddDestinationStock, input)


# dex:group group-id:transfer group-label:"Move stock"
# dex:explanation text:"Add the transferred units to destination stock and complete the transfer."
class AddDestinationStock(Step[Transfer]):
    def __init__(self, warehouse: Warehouse):
        self.warehouse = warehouse

    def get_step_options(self) -> StepOptions:
        return forward_options().on_execute_failure_proceed_to(BeginReversal)

    async def execute(self, context: AsyncContext, input: Transfer) -> StepDecision:
        await apply_stage(self.warehouse, context, input, "add", input.destination,
                          "/warehouse/stock/additions")
        PROGRESS.set(context, Progress("completed", "add"))
        STAGE_DEADLINE.delete(context)
        return graceful_complete("completed")


# dex:group group-id:transfer group-label:"Move stock"
# dex:explanation text:"Prepare to undo the failed stage and every earlier stage."
class BeginReversal(Step[Transfer]):
    def execute(self, context: Context, input: Transfer) -> StepDecision:
        stage = PROGRESS.get(context).stage
        last = FORWARD_STAGES.index(stage)
        remaining = list(reversed(FORWARD_STAGES[:last + 1]))
        now = time.time()
        PROGRESS.set(context, Progress("in_progress", stage, "Reversing transfer", remaining))
        STAGE_DEADLINE.delete(context)
        return go_to(ReverseTransfer, ReversalWork(
            stage, remaining, now + REVERSAL_WINDOW.total_seconds(), now,
        ))


# dex:group group-id:reversal group-label:"Reverse transfer"
# dex:explanation text:"Retry unconfirmed reversals within the shared reversal deadline."
class ReverseTransfer(Step[ReversalWork]):
    def __init__(self, warehouse: Warehouse):
        self.warehouse = warehouse

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=45),
            execute_retry=RetryPolicy(maximum_interval=timedelta(seconds=30),
                                      total_duration=REVERSAL_WINDOW),
            wait_for_failure=WaitForFailurePolicy.PROCEED,
        ).on_execute_failure_proceed_to(ReversalFailed)

    def wait_for(self, context: Context, input: ReversalWork) -> Wait:
        delay = math.ceil(input.retry_at - time.time())
        if delay <= 0:
            return Wait.skip_immediately()
        return Wait.until(Timer.by_duration(timedelta(seconds=delay)))

    async def execute(self, context: AsyncContext, input: ReversalWork) -> StepDecision:
        remaining = []
        for stage in input.remaining:
            try:
                await self.warehouse.reverse(context.flow_id, stage, input.deadline)
            except (httpx.HTTPError, TimeoutError):
                remaining.append(stage)

        now = time.time()
        if remaining and now < input.deadline:
            PROGRESS.set(context, Progress("in_progress", input.failed_stage,
                                           "Reversing transfer", remaining))
            return go_to(ReverseTransfer, ReversalWork(
                input.failed_stage, remaining, input.deadline,
                min(now + REVERSAL_INTERVAL, input.deadline),
            ))

        detail = "Reversal deadline expired" if remaining else "Transfer reversed"
        PROGRESS.set(context, Progress("failed", input.failed_stage, detail, remaining))
        return force_fail(detail)


# dex:group group-id:reversal group-label:"Reverse transfer"
# dex:explanation text:"Record which reversals remain unconfirmed if the recovery Step cannot finish."
class ReversalFailed(Step[ReversalWork]):
    def execute(self, context: Context, input: ReversalWork) -> StepDecision:
        detail = "Recovery could not confirm all reversals"
        PROGRESS.set(context, Progress("failed", input.failed_stage, detail, input.remaining))
        return force_fail(detail)


class WarehouseTransferFlow(Flow[Transfer]):
    def __init__(self, warehouse: Warehouse):
        self.check_stock = CheckStock(warehouse)
        self.stock_check_failed = StockCheckFailed()
        self.dispatch = WriteDispatchNote(warehouse)
        self.remove = RemoveSourceStock(warehouse)
        self.arrival = WriteArrivalNote(warehouse)
        self.add = AddDestinationStock(warehouse)
        self.begin_reversal = BeginReversal()
        self.reverse = ReverseTransfer(warehouse)
        self.reversal_failed = ReversalFailed()

    def get_steps(self) -> StepList[Transfer]:
        return StepList.start_step(self.check_stock).other_steps(
            self.stock_check_failed, self.dispatch, self.remove, self.arrival,
            self.add, self.begin_reversal, self.reverse, self.reversal_failed,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(PROGRESS, STAGE_DEADLINE)
