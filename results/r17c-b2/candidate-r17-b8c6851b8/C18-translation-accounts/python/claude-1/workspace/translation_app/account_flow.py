"""One vendor account: at most 25 translations at once, at most 500 documents waiting.

A long-lived Flow per account (Flow ID = account name). 25 slot workers share one waiting
list (a Channel). Closing the intake stops new starts, lets running translations finish,
hands waiting documents back to their jobs, and then shuts the run down. A later document
starts a new run.
"""
from __future__ import annotations

from datetime import timedelta

from dex import (
    AsyncContext, Attribute, Channel, Context, Flow, FlowNotActiveOrNotFoundError,
    FlowClosingError, FlowNotFoundError, FlowStatus, PersistenceSchema, RetryPolicy, RPCInvokeOptions,
    RPCResult, Step, StepDecision, StepList, StepMovement, StepOptions, Timer, Wait,
    dead_end, force_complete_if_channels_empty, go_to, go_to_many, rpc,
)

from . import config
from .models import AccountStart, AdmitReply, QueueEntry, SlotWork
from .services import Services

CLOSING = Attribute("intake-closing", bool)   # also the admission lock
WAITING = Attribute("waiting", int)
RUNNING = Attribute("running", int)
LIVE_WORKERS = Attribute("live-workers", int)

REQUESTS = Channel("waiting-list", QueueEntry)
WAKE = Channel("wake", str)  # one token per worker when the intake closes

_LOCK = (CLOSING.lock(),)


def admit_options(request_id: str) -> RPCInvokeOptions:
    return RPCInvokeOptions(request_id=request_id)


# dex:group group-id:account group-label:"Account"
# dex:explanation text:"Open the account: start one worker per translation slot."
class OpenAccount(Step[AccountStart]):
    def __init__(self, worker: "TakeNext") -> None:
        self.worker = worker

    def execute(self, context: Context, input: AccountStart) -> StepDecision:
        LIVE_WORKERS.set(context, config.MAX_RUNNING_PER_ACCOUNT)
        return go_to_many(*[
            StepMovement.of(self.worker, i) for i in range(config.MAX_RUNNING_PER_ACCOUNT)
        ])


# dex:group group-id:slots group-label:"Translation slots"
# dex:explanation text:"A free slot takes the next waiting document, unless the intake is closed."
class TakeNext(Step[int]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=_LOCK)

    def wait_for(self, context: Context, input: int) -> Wait:
        # WAKE is declared first: a closing account wins over waiting documents.
        return Wait.any_of(WAKE.for_one(), REQUESTS.for_one())

    def execute(self, context: Context, input: int) -> StepDecision:
        entries = REQUESTS.results(context)
        if WAKE.results(context) or not entries:
            return go_to(WorkerExit, input)
        entry = entries[0]
        if CLOSING.get(context):
            REQUESTS.publish(context, entry)  # give it back; the drain hands it to its job
            return go_to(WorkerExit, input)
        WAITING.set(context, max(0, WAITING.get(context) - 1))
        RUNNING.set(context, RUNNING.get(context) + 1)
        return go_to(GrantSlot, SlotWork(entry, input))


# dex:group group-id:slots group-label:"Translation slots"
# dex:explanation text:"Tell the document's job that it may translate now; skip jobs that no longer want it."
class GrantSlot(Step[SlotWork]):
    def __init__(self, services: Services) -> None:
        self.s = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_retry=RetryPolicy(total_duration=timedelta(days=30)))

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: SlotWork
    ) -> StepDecision:
        entry = input.entry
        try:
            granted = await self.s.client.invoke_rpc(
                self.s.job_flow.grant_slot, entry.submission_number, run_id=entry.job_run_id,
                options=RPCInvokeOptions(request_id=f"grant:{context.run_id}:{context.step_execution_id}"),
            )
        except (FlowNotActiveOrNotFoundError, FlowClosingError, FlowNotFoundError):
            granted = False  # stopped or replaced while waiting
        if granted:
            return go_to(WatchTranslation, input)
        return go_to(ReleaseSlot, input.worker)


# dex:group group-id:slots group-label:"Translation slots"
# dex:explanation text:"Hold the slot while the job's run is open (it may take hours); free it when it closes."
class WatchTranslation(Step[SlotWork]):
    def __init__(self, services: Services) -> None:
        self.s = services

    def wait_for(self, context: Context, input: SlotWork) -> Wait:
        return Wait.until(Timer.by_duration(timedelta(seconds=config.MONITOR_POLL_SECONDS)))

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: SlotWork
    ) -> StepDecision:
        entry = input.entry
        try:
            info = await self.s.client.describe_flow(entry.submission_number, run_id=entry.job_run_id)
            running = info.status is FlowStatus.RUNNING
        except FlowNotFoundError:
            running = False
        if running:
            return go_to(WatchTranslation, input)
        return go_to(ReleaseSlot, input.worker)


# dex:group group-id:slots group-label:"Translation slots"
# dex:explanation text:"The translation ended (finished, failed or stopped): free the slot."
class ReleaseSlot(Step[int]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=_LOCK)

    def execute(self, context: Context, input: int) -> StepDecision:
        RUNNING.set(context, max(0, RUNNING.get(context) - 1))
        if CLOSING.get(context):
            return go_to(WorkerExit, input)
        return go_to(TakeNext, input)


# dex:group group-id:closing group-label:"Closing"
# dex:explanation text:"A slot worker stops; the last one starts the drain."
class WorkerExit(Step[int]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=_LOCK)

    def execute(self, context: Context, input: int) -> StepDecision:
        live = LIVE_WORKERS.get(context) - 1
        LIVE_WORKERS.set(context, live)
        if live > 0:
            return dead_end()
        return go_to(HandBackWaiting, None)


# dex:group group-id:closing group-label:"Closing"
# dex:explanation text:"Hand every waiting document back to its job, then shut the account down."
class HandBackWaiting(Step[None]):
    def __init__(self, services: Services) -> None:
        self.s = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_retry=RetryPolicy(total_duration=timedelta(days=30)))

    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(REQUESTS.at_most(config.MAX_WAITING_PER_ACCOUNT * 2))

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: None
    ) -> StepDecision:
        for entry in REQUESTS.results(context):
            try:
                await self.s.client.invoke_rpc(
                    self.s.job_flow.return_to_submitter, entry.submission_number,
                    run_id=entry.job_run_id,
                    options=RPCInvokeOptions(request_id=f"handback:{context.run_id}:{entry.job_run_id}"),
                )
            except (FlowNotActiveOrNotFoundError, FlowClosingError, FlowNotFoundError):
                pass  # the job is gone (stopped); nothing to hand back
        return force_complete_if_channels_empty(None, StepMovement.of(HandBackWaiting, None), REQUESTS)


class VendorAccountFlow(Flow[AccountStart]):
    def __init__(self, services: Services) -> None:
        self.s = services
        self.take_next = TakeNext()
        self.open_account = OpenAccount(self.take_next)
        self.grant_slot = GrantSlot(services)
        self.watch = WatchTranslation(services)
        self.release = ReleaseSlot()
        self.worker_exit = WorkerExit()
        self.hand_back = HandBackWaiting(services)

    def get_steps(self) -> StepList[AccountStart]:
        return StepList.start_step(self.open_account).other_steps(
            self.take_next, self.grant_slot, self.watch, self.release, self.worker_exit, self.hand_back,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(CLOSING, WAITING, RUNNING, LIVE_WORKERS, REQUESTS, WAKE)

    @rpc(timeout=timedelta(seconds=30), lock_wait=timedelta(seconds=15), lock_attributes=[CLOSING.lock()])
    def admit(self, context: Context, entry: QueueEntry) -> RPCResult[AdmitReply]:
        if CLOSING.get(context):
            return RPCResult(AdmitReply(False, "closing"))
        if WAITING.get(context) >= config.MAX_WAITING_PER_ACCOUNT:
            return RPCResult(AdmitReply(False, "full"))
        REQUESTS.publish(context, entry)
        WAITING.set(context, WAITING.get(context) + 1)
        return RPCResult(AdmitReply(True, "", context.run_id))

    @rpc(timeout=timedelta(seconds=30), lock_wait=timedelta(seconds=15), lock_attributes=[CLOSING.lock()])
    def close_intake(self, context: Context) -> RPCResult[bool]:
        """Returns False when the intake was already closed."""
        if CLOSING.get(context):
            return RPCResult(False)
        CLOSING.set(context, True)
        for _ in range(config.MAX_RUNNING_PER_ACCOUNT):
            WAKE.publish(context, "close")
        return RPCResult(True)
