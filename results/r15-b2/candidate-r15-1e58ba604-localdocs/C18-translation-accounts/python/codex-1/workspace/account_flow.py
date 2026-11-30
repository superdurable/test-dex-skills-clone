from dataclasses import dataclass, field, replace
from datetime import datetime, timedelta, timezone

from dex import (
    AsyncContext, Attribute, Channel, Context, Flow, FlowStatus,
    PersistenceSchema, RPCResult, Step, StepDecision, StepList, StepMovement,
    StepOptions, Timer, Wait, dead_end, go_to, go_to_many, rpc,
)

from model import RUNNING_LIMIT, WAITING_LIMIT, Work, start_once
from translation_flow import JOB, JOB_STATE, TranslationState, VENDOR_MAX


@dataclass(frozen=True)
class AccountState:
    intake: str = "open"
    close_requested_at: datetime | None = None
    waiting: list[Work] = field(default_factory=list)
    running: list[str] = field(default_factory=list)


@dataclass(frozen=True)
class AccountCounts:
    intake: str
    waiting: int
    running: int


@dataclass(frozen=True)
class Offer:
    work: Work
    submitted_at: datetime


INTAKE = Attribute("account-intake", AccountState)
WAKE = Channel("dispatch-wakeup", type(None))
INTAKE_LOCK = INTAKE.lock()
POLL = timedelta(seconds=3)


def counts(state: AccountState) -> AccountCounts:
    return AccountCounts(state.intake, len(state.waiting), len(state.running))


def wake_dispatch(context: Context) -> None:
    # All publishers hold INTAKE_LOCK. A pending signal covers every change
    # until dispatch takes a fresh snapshot under the same lock.
    if WAKE.size(context) == 0:
        WAKE.publish(context, None)


# dex:group group-id:dispatch group-label:"Dispatch waiting documents"
# dex:explanation text:"Wait for an admission or a free slot."
class AwaitDispatch(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(WAKE.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        return go_to(DispatchTranslation, None)


# dex:group group-id:dispatch group-label:"Dispatch waiting documents"
# dex:explanation text:"Reserve one slot and dispatch the oldest waiting document."
class DispatchTranslation(Step[None]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(INTAKE_LOCK,))

    def execute(self, context: Context, input: None) -> StepDecision:
        state = INTAKE.get(context)
        if state.intake != "open" or not state.waiting or len(state.running) >= RUNNING_LIMIT:
            return go_to(AwaitDispatch, None)
        work = state.waiting[0]
        INTAKE.set(context, replace(
            state, waiting=state.waiting[1:], running=[*state.running, work.job_flow_id],
        ))
        return go_to_many(
            StepMovement.of(StartTranslation, work),
            StepMovement.of(DispatchTranslation, None),
        )


# dex:group group-id:track group-label:"Track translation"
# dex:explanation text:"Start the standalone translation by its stable identity."
class StartTranslation(Step[Work]):
    def __init__(self, runtime):
        self.runtime = runtime

    def get_step_options(self) -> StepOptions:
        return StepOptions().on_execute_failure_proceed_to(RetryTranslationStart)

    async def execute(self, context: AsyncContext, input: Work) -> StepDecision:
        flow_id = input.job_flow_id
        await self.runtime.client.start_flow(
            self.runtime.translation, flow_id, input,
            start_once(flow_id).with_attribute(JOB, input).with_attribute(JOB_STATE, TranslationState()),
        )
        return go_to(CheckTranslation, input)


# dex:group group-id:track group-label:"Track translation"
# dex:explanation text:"Retry the same translation start after a durable delay."
class RetryTranslationStart(Step[Work]):
    def wait_for(self, context: Context, input: Work) -> Wait:
        return Wait.until(Timer.by_duration(POLL))

    def execute(self, context: Context, input: Work) -> StepDecision:
        return go_to(StartTranslation, input)


# dex:group group-id:track group-label:"Track translation"
# dex:explanation text:"Read the standalone job's lifecycle and release its slot after it finishes."
class CheckTranslation(Step[Work]):
    def __init__(self, runtime):
        self.runtime = runtime

    def get_step_options(self) -> StepOptions:
        return StepOptions().on_execute_failure_proceed_to(ResumeTracking)

    def wait_for(self, context: Context, input: Work) -> Wait:
        return Wait.until(Timer.by_duration(POLL))

    async def execute(self, context: AsyncContext, input: Work) -> StepDecision:
        flow_id = input.job_flow_id
        # DISALLOW means this ID addresses exactly one attempt.
        info = await self.runtime.client.describe_flow(flow_id)
        if info.status == FlowStatus.RUNNING:
            return go_to(CheckTranslation, input)
        values = await self.runtime.client.get_attributes(flow_id, JOB_STATE)
        if values[JOB_STATE].phase == "translating":
            # An out-of-band Dex stop may end the Flow while its HTTP effect
            # still runs. Hold the slot through the maximum vendor duration.
            return go_to(HoldInterruptedSlot, input)
        return go_to(ReleaseSlot, input)


# dex:group group-id:track group-label:"Track translation"
# dex:explanation text:"Resume observation of an existing translation after a tracking error."
class ResumeTracking(Step[Work]):
    def execute(self, context: Context, input: Work) -> StepDecision:
        return go_to(CheckTranslation, input)


# dex:group group-id:track group-label:"Track translation"
# dex:explanation text:"Wait out a vendor call after an out-of-band interruption."
class HoldInterruptedSlot(Step[Work]):
    def wait_for(self, context: Context, input: Work) -> Wait:
        return Wait.until(Timer.by_duration(VENDOR_MAX + timedelta(minutes=1)))

    def execute(self, context: Context, input: Work) -> StepDecision:
        return go_to(ReleaseSlot, input)


# dex:group group-id:track group-label:"Track translation"
# dex:explanation text:"Free capacity and finish draining a closed intake."
class ReleaseSlot(Step[Work]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(INTAKE_LOCK,))

    def execute(self, context: Context, input: Work) -> StepDecision:
        state = INTAKE.get(context)
        remaining = [item for item in state.running if item != input.job_flow_id]
        intake = "closed" if state.intake == "draining" and not remaining else state.intake
        INTAKE.set(context, replace(state, intake=intake, running=remaining))
        if intake == "open" and state.waiting:
            wake_dispatch(context)
        return dead_end()


class AccountFlow(Flow[None]):
    def __init__(self, runtime):
        self.await_dispatch = AwaitDispatch()
        self.dispatch = DispatchTranslation()
        self.start = StartTranslation(runtime)
        self.retry_start = RetryTranslationStart()
        self.check = CheckTranslation(runtime)
        self.resume_tracking = ResumeTracking()
        self.hold = HoldInterruptedSlot()
        self.release = ReleaseSlot()

    def get_steps(self) -> StepList[None]:
        return StepList.start_step(self.await_dispatch).other_steps(
            self.dispatch, self.start, self.retry_start, self.check,
            self.resume_tracking, self.hold, self.release,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(INTAKE, WAKE)

    @rpc(lock_attributes=(INTAKE_LOCK,))
    def offer_document(self, context: Context, input: Offer) -> RPCResult[str]:
        state = INTAKE.get(context)
        flow_id = input.work.job_flow_id
        if flow_id in state.running or any(item.job_flow_id == flow_id for item in state.waiting):
            return RPCResult("admitted")
        if state.intake == "draining":
            return RPCResult("draining")
        reopening = state.intake == "closed"
        if reopening:
            if input.submitted_at <= state.close_requested_at:
                return RPCResult("closed")
            state = replace(state, intake="open")
        steps = (StepMovement.of(DispatchTranslation, None),) if reopening else ()
        if len(state.waiting) >= WAITING_LIMIT:
            if reopening:
                INTAKE.set(context, state)
            return RPCResult("full", next_steps=steps)

        INTAKE.set(context, replace(state, waiting=[*state.waiting, input.work]))
        if not reopening:
            wake_dispatch(context)
        return RPCResult("admitted", next_steps=steps)

    @rpc(lock_attributes=(INTAKE_LOCK,))
    def close_intake(self, context: Context) -> RPCResult[AccountCounts]:
        state = INTAKE.get(context)
        if state.intake == "open":
            state = replace(
                state, intake="draining" if state.running else "closed",
                close_requested_at=datetime.now(timezone.utc),
            )
            INTAKE.set(context, state)
            return RPCResult(counts(state), canceling_steps=(AwaitDispatch, DispatchTranslation))
        return RPCResult(counts(state))

