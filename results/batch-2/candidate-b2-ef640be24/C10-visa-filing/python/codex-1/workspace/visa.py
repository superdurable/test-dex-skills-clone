from __future__ import annotations

import asyncio
from dataclasses import dataclass
from datetime import timedelta

from dex import (AsyncContext, Attribute, Channel, Context, Flow, PersistenceSchema,
                 RPCResult, RetryPolicy, Step, StepDecision, StepList, StepMovement,
                 StepOptions, Stream, Timer, Wait, dead_end, force_complete, go_to,
                 go_to_many, graceful_complete, rpc)

@dataclass(frozen=True)
class Application:
    application_number: str
    traveler: str
    documents: list[str]

DATA = Attribute('application', Application)
PHASE = Attribute('phase', str)
CASE = Attribute('case-number', str)
CHECK = Attribute('check-status', str)
SLOT = Attribute('pickup-slot', str)
PICKUP = Channel('pickup', str)
PROGRESS = Stream('check-changes', str, 1048576)

# External boundaries are intentionally fixed-result functions. Real implementations
# must honor the supplied idempotency keys and bound their network calls.
async def submit(application: Application, reference: str) -> str:
    return 'CASE-' + reference

async def lookup(case: str) -> str:
    return 'approved'

async def notify_staff(application: Application, reason: str, key: str) -> None:
    return None

async def withdraw(reference: str, case: str | None, key: str) -> None:
    return None

async def notify_traveler(application: Application, reason: str, key: str) -> None:
    return None

# dex:group group-id:submission group-label:"Submission"
# dex:explanation text:"Submit using a stable reference, retrying at most five times."
class Submit(Step[Application]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(seconds=30), execute_retry=RetryPolicy(maximum_attempts=5, total_duration=timedelta(minutes=5))).on_execute_failure_proceed_to(SubmissionFailed)

    async def execute(self, context: AsyncContext, input: Application) -> StepDecision:  # type: ignore[override]
        DATA.set(context, input)
        PHASE.set(context, 'submitting')
        case = await asyncio.wait_for(submit(input, input.application_number), 10)
        CASE.set(context, case)
        PHASE.set(context, 'security check')
        return go_to_many(StepMovement.of(PollCheck, case), StepMovement.of(CheckDeadline, None))

# dex:group group-id:submission group-label:"Submission"
# dex:explanation text:"Record submission failure and notify staff."
class SubmissionFailed(Step[Application]):
    async def execute(self, context: AsyncContext, input: Application) -> StepDecision:  # type: ignore[override]
        await asyncio.wait_for(notify_staff(input, 'submission failed', input.application_number + ':submission-failed'), 10)
        DATA.set(context, input)
        PHASE.set(context, 'submission failed')
        return graceful_complete('submission failed')

# dex:group group-id:check group-label:"Security check"
# dex:explanation text:"Poll the portal and commit each changed status."
class PollCheck(Step[str]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(days=3), heartbeat_timeout=timedelta(minutes=1), execute_retry=RetryPolicy(maximum_attempts=5, total_duration=timedelta(days=3)))

    async def execute(self, context: AsyncContext, input: str) -> StepDecision:  # type: ignore[override]
        previous = CHECK.get(context)
        while True:
            status = await asyncio.wait_for(lookup(input), 10)
            if status not in ('received', 'in review', 'approved', 'refused'):
                raise ValueError('Unknown consulate status')
            if status != previous:
                CHECK.set(context, status)
                PROGRESS.write(context, status)
                if status == 'approved':
                    PHASE.set(context, 'awaiting pickup')
                    return go_to(AwaitPickup, None).with_canceling_steps(CheckDeadline)
                if status == 'refused':
                    PHASE.set(context, 'refused')
                    return force_complete('refused')
                return go_to(PollCheck, input)
            await context.heartbeat(status)
            await asyncio.sleep(20)

# dex:group group-id:check group-label:"Security check"
# dex:explanation text:"Close an unfinished check after three days and notify staff."
class CheckDeadline(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(Timer.by_duration(timedelta(days=3)))

    async def execute(self, context: AsyncContext, input: None) -> StepDecision:  # type: ignore[override]
        application = DATA.get(context)
        if application is None:
            raise ValueError('Application missing')
        await asyncio.wait_for(notify_staff(application, 'check overdue', application.application_number + ':overdue'), 10)
        PHASE.set(context, 'check overdue')
        return force_complete('check overdue')

# dex:group group-id:pickup group-label:"Pickup"
# dex:explanation text:"Wait for the traveler to choose a pickup slot."
class AwaitPickup(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(PICKUP.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        SLOT.set(context, PICKUP.results(context)[0])
        PHASE.set(context, 'completed')
        return graceful_complete('completed')

class VisaApplication(Flow[Application]):
    def __init__(self) -> None:
        self.submit = Submit()
        self.failed = SubmissionFailed()
        self.poll = PollCheck()
        self.deadline = CheckDeadline()
        self.pickup = AwaitPickup()

    def get_steps(self) -> StepList[Application]:
        return StepList.start_step(self.submit).other_steps(self.failed, self.poll, self.deadline, self.pickup)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(DATA, PHASE, CASE, CHECK, SLOT, PICKUP, PROGRESS)

    @rpc
    def choose_pickup(self, context: Context, slot: str) -> RPCResult[bool]:
        if not slot.strip() or PHASE.get(context) != 'awaiting pickup':
            return RPCResult(False)
        PICKUP.publish(context, slot)
        return RPCResult(True)

    async def handle_timeout(self, context: AsyncContext) -> StepDecision:
        application = DATA.get(context)
        if application is None:
            raise ValueError('Application missing at timeout')
        reference = application.application_number
        await asyncio.wait_for(withdraw(reference, CASE.get(context), reference + ':withdraw'), 10)
        await asyncio.wait_for(notify_traveler(application, 'expired', reference + ':expired'), 10)
        PHASE.set(context, 'expired')
        return force_complete('expired')
