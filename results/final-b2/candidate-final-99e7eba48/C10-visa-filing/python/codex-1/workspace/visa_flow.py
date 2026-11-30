from __future__ import annotations

import asyncio
from dataclasses import dataclass
from datetime import timedelta

from dex import (AsyncContext, Attribute, Channel, Context, Flow, PersistenceSchema,
                 RetryPolicy, RPCResult, Step, StepDecision, StepList, StepMovement,
                 StepOptions, Stream, Timer, Wait, go_to, go_to_many,
                 graceful_complete, dead_end, rpc)


@dataclass(frozen=True)
class Application:
    application_number: str
    traveler: str
    documents: list[str]


@dataclass(frozen=True)
class CheckObservation:
    application: Application
    case_number: str
    status: str


APPLICATION = Attribute('application', Application)
CASE = Attribute('case-number', str)
STATUS = Attribute('application-status', str)
CHECK = Attribute('check-status', str)
PICKUP = Attribute('pickup-slot', str)
SLOTS = Channel('pickup-requests', str)
CHANGES = Stream('check-changes', str, 1048576)

# Fixed substitutes for external systems. Reference and operation keys are
# supplied explicitly so a real adapter can preserve idempotency on retries.
async def submit(reference: str, application: Application) -> str:
    return 'CASE-' + reference

async def lookup(case_number: str) -> str:
    return 'approved'

async def withdraw(reference: str, case_number: str | None) -> None:
    pass

async def notify(recipient: str, message: str, operation_key: str) -> None:
    pass


# dex:group group-id:submission group-label:"Submission"
# dex:explanation text:"Submit using the application number as the portal reference."
class SubmitApplication(Step[Application]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(seconds=10),
            execute_retry=RetryPolicy(maximum_attempts=5, total_duration=timedelta(minutes=3))).on_execute_failure_proceed_to(SubmissionFailed)

    async def execute(self, context: AsyncContext, input: Application) -> StepDecision:
        APPLICATION.set(context, input)
        case = await asyncio.wait_for(submit(input.application_number, input), 5)
        CASE.set(context, case)
        STATUS.set(context, 'security check')
        return go_to_many(StepMovement.of(PollSecurityCheck, input),
                          StepMovement.of(CheckDeadline, input))


# dex:group group-id:submission group-label:"Submission"
# dex:explanation text:"Record exhausted submission attempts and notify staff."
class SubmissionFailed(Step[Application]):
    async def execute(self, context: AsyncContext, input: Application) -> StepDecision:
        await asyncio.wait_for(notify('staff', 'submission failed', input.application_number + ':submission-failed'), 5)
        APPLICATION.set(context, input)
        STATUS.set(context, 'submission failed')
        return graceful_complete('submission failed')


# dex:group group-id:check group-label:"Security check"
# dex:explanation text:"Poll the consulate until the observed status changes."
class PollSecurityCheck(Step[Application]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(days=4), heartbeat_timeout=timedelta(minutes=2),
            execute_retry=RetryPolicy(maximum_attempts=5, total_duration=timedelta(days=4)))

    async def execute(self, context: AsyncContext, input: Application) -> StepDecision:
        previous = CHECK.get(context)
        case = CASE.get(context)
        while True:
            state = await asyncio.wait_for(lookup(case), 5)
            if state not in ('received', 'in review', 'approved', 'refused'):
                raise ValueError('Unknown consulate status: ' + state)
            if state != previous:
                return go_to(RecordCheckStatus, CheckObservation(input, case, state))
            await context.heartbeat(state)
            await asyncio.sleep(30)


# dex:group group-id:check group-label:"Security check"
# dex:explanation text:"Save and publish each changed check status."
class RecordCheckStatus(Step[CheckObservation]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATUS.lock(),))

    async def execute(self, context: AsyncContext, input: CheckObservation) -> StepDecision:
        if STATUS.get(context) != 'security check':
            return dead_end()
        CHECK.set(context, input.status)
        CHANGES.write(context, input.status)
        if input.status == 'refused':
            STATUS.set(context, 'refused')
            return graceful_complete('refused').with_canceling_steps(CheckDeadline)
        if input.status == 'approved':
            STATUS.set(context, 'awaiting pickup')
            return go_to(AwaitPickup, input.application).with_canceling_steps(CheckDeadline)
        return go_to(PollSecurityCheck, input.application)


# dex:group group-id:check group-label:"Security check"
# dex:explanation text:"Mark the check overdue if it has not finished after three days."
class CheckDeadline(Step[Application]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATUS.lock(),))

    def wait_for(self, context: Context, input: Application) -> Wait:
        return Wait.until(Timer.by_duration(timedelta(days=3)))

    def execute(self, context: Context, input: Application) -> StepDecision:
        if STATUS.get(context) != 'security check':
            return go_to(CheckFinished, input)
        STATUS.set(context, 'check overdue')
        return go_to(NotifyOverdue, input).with_canceling_steps(PollSecurityCheck, RecordCheckStatus)


# dex:group group-id:check group-label:"Security check"
# dex:explanation text:"End the watchdog after a completed check."
class CheckFinished(Step[Application]):
    def execute(self, context: Context, input: Application) -> StepDecision:
        return dead_end()


# dex:group group-id:check group-label:"Security check"
# dex:explanation text:"Notify staff that the check is overdue."
class NotifyOverdue(Step[Application]):
    async def execute(self, context: AsyncContext, input: Application) -> StepDecision:
        await asyncio.wait_for(notify('staff', 'check overdue', input.application_number + ':overdue'), 5)
        return graceful_complete('check overdue')


# dex:group group-id:pickup group-label:"Passport pickup"
# dex:explanation text:"Wait for the traveler to choose a pickup slot."
class AwaitPickup(Step[Application]):
    def wait_for(self, context: Context, input: Application) -> Wait:
        return Wait.until(SLOTS.for_one())

    def execute(self, context: Context, input: Application) -> StepDecision:
        PICKUP.set(context, SLOTS.results(context)[0])
        STATUS.set(context, 'finished')
        return graceful_complete('finished')


# dex:group group-id:expiry group-label:"Expiry"
# dex:explanation text:"Withdraw the case and notify the traveler when the application expires."
class ExpireApplication(Step[None]):
    async def execute(self, context: AsyncContext, input: None) -> StepDecision:
        application = APPLICATION.get(context)
        reference = application.application_number if application else context.flow_id
        await asyncio.wait_for(withdraw(reference, CASE.get(context)), 5)
        await asyncio.wait_for(notify(application.traveler if application else reference,
            'application expired', reference + ':expired'), 5)
        STATUS.set(context, 'expired')
        return graceful_complete('expired')


class VisaApplicationFlow(Flow[Application]):
    def __init__(self) -> None:
        self.submit = SubmitApplication()
        self.failed = SubmissionFailed()
        self.poll = PollSecurityCheck()
        self.record = RecordCheckStatus()
        self.deadline = CheckDeadline()
        self.check_finished = CheckFinished()
        self.overdue = NotifyOverdue()
        self.pickup = AwaitPickup()
        self.expire = ExpireApplication()

    def get_steps(self) -> StepList[Application]:
        return StepList.start_step(self.submit).other_steps(self.failed, self.poll, self.record,
            self.deadline, self.check_finished, self.overdue, self.pickup, self.expire)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(APPLICATION, CASE, STATUS, CHECK, PICKUP, SLOTS, CHANGES)

    def handle_timeout(self, context: Context) -> StepDecision:
        return go_to(ExpireApplication, None)

    @rpc(lock_attributes=(STATUS.lock(),))
    def choose_pickup(self, context: Context, slot: str) -> RPCResult[bool]:
        if STATUS.get(context) != 'awaiting pickup' or not slot.strip():
            return RPCResult(False)
        SLOTS.publish(context, slot)
        STATUS.set(context, 'pickup requested')
        return RPCResult(True)
