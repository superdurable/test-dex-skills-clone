"""Visa application process: submit, security check, pickup slot, 14-day expiry."""
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone

from dex import (
    AsyncContext, Attribute, Channel, Context, Flow, PersistenceSchema, RetryPolicy,
    RPCResult, Step, StepDecision, StepList, StepOptions, Timer, Wait, force_complete,
    go_to, graceful_complete, rpc,
)

from . import services

LEGAL_DEADLINE = timedelta(days=14)
CHECK_DEADLINE = timedelta(days=3)
MAX_POLL_SECONDS = 120
SUBMIT_ATTEMPTS = 5

# Overall states (STATE attribute)
SUBMITTING = "submitting"
SECURITY_CHECK = "security check"
AWAITING_PICKUP = "awaiting pickup slot"
PICKUP_SCHEDULED = "pickup scheduled"
REFUSED = "refused"
SUBMISSION_FAILED = "submission failed"
CHECK_OVERDUE = "check overdue"
EXPIRED = "expired"


@dataclass(frozen=True)
class VisaApplication:
    application_number: str
    traveler: str
    documents: list[str] = field(default_factory=list)


@dataclass(frozen=True)
class CheckInput:
    application: VisaApplication
    case_number: str
    deadline_epoch: float  # when the security check counts as overdue
    polls: int = 0


APPLICATION = Attribute("application", VisaApplication)
STATE = Attribute("state", str)
CHECK_STATUS = Attribute("check-status", str)  # received / in review / approved / refused
CASE_NUMBER = Attribute("case-number", str)
PICKUP_SLOT = Attribute("pickup-slot", str)
REVISION = Attribute("revision", int)  # bumped on every traveler-visible change
PICKUP_REQUESTS = Channel("pickup-requests", str)


def _bump(context: Context | AsyncContext) -> None:
    REVISION.set(context, REVISION.get(context) + 1)


def _set_state(context: Context | AsyncContext, state: str) -> None:
    STATE.set(context, state)
    _bump(context)


def submission_reference(application_number: str) -> str:
    """Stable portal reference: every retry of the submission is one submission."""
    return f"visa-application-{application_number}"


# dex:group group-id:submit group-label:"Submission"
# dex:explanation text:"Submit the application to the consulate portal; up to 5 tries."
class SubmitApplication(Step[VisaApplication]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=30),
            execute_retry=RetryPolicy(maximum_attempts=SUBMIT_ATTEMPTS),
        ).on_execute_failure_proceed_to(RecordSubmissionFailed)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: VisaApplication
    ) -> StepDecision:
        case_number = await services.submit_application(
            submission_reference(input.application_number),
            input.application_number, input.traveler, list(input.documents),
        )
        CASE_NUMBER.set(context, case_number)
        _set_state(context, SECURITY_CHECK)
        deadline = datetime.now(timezone.utc) + CHECK_DEADLINE
        return go_to(CheckSecurity, CheckInput(input, case_number, deadline.timestamp()))


# dex:group group-id:submit group-label:"Submission"
# dex:explanation text:"Record a refused submission and notify staff."
class RecordSubmissionFailed(Step[VisaApplication]):
    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: VisaApplication
    ) -> StepDecision:
        await services.notify_staff(
            input.application_number,
            f"Submission to the consulate portal failed after {SUBMIT_ATTEMPTS} tries.",
        )
        _set_state(context, SUBMISSION_FAILED)
        return graceful_complete(SUBMISSION_FAILED)


# dex:group group-id:check group-label:"Security check"
# dex:explanation text:"Look up the check status with growing intervals until it is final or overdue."
class CheckSecurity(Step[CheckInput]):
    def wait_for(self, context: Context, input: CheckInput) -> Wait:
        if input.polls == 0:
            return Wait.skip_immediately()
        remaining = input.deadline_epoch - datetime.now(timezone.utc).timestamp()
        interval = min(MAX_POLL_SECONDS, 5 * 1.5 ** input.polls, max(1, remaining))
        return Wait.until(Timer.by_duration(timedelta(seconds=max(1, int(interval)))))

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: CheckInput
    ) -> StepDecision:
        status = await services.security_check_status(input.case_number)
        if status != CHECK_STATUS.get(context):
            CHECK_STATUS.set(context, status)
            _bump(context)
        if status == "approved":
            _set_state(context, AWAITING_PICKUP)
            return go_to(AwaitPickup, input.application)
        if status == "refused":
            _set_state(context, REFUSED)
            return graceful_complete(REFUSED)
        if datetime.now(timezone.utc).timestamp() >= input.deadline_epoch:
            return go_to(RecordCheckOverdue, input.application)
        return go_to(CheckSecurity, CheckInput(
            input.application, input.case_number, input.deadline_epoch, input.polls + 1))


# dex:group group-id:check group-label:"Security check"
# dex:explanation text:"The check did not finish within 3 days: record it and notify staff."
class RecordCheckOverdue(Step[VisaApplication]):
    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: VisaApplication
    ) -> StepDecision:
        await services.notify_staff(input.application_number, "Security check overdue (not finished within 3 days).")
        _set_state(context, CHECK_OVERDUE)
        return graceful_complete(CHECK_OVERDUE)


# dex:group group-id:pickup group-label:"Passport pickup"
# dex:explanation text:"Wait for the traveler to choose a passport pickup slot."
class AwaitPickup(Step[VisaApplication]):
    def wait_for(self, context: Context, input: VisaApplication) -> Wait:
        return Wait.until(PICKUP_REQUESTS.for_one())

    def execute(self, context: Context, input: VisaApplication) -> StepDecision:
        slot = PICKUP_REQUESTS.results(context)[0]
        _set_state(context, PICKUP_SCHEDULED)
        return graceful_complete(slot)


class VisaApplicationFlow(Flow[VisaApplication]):
    def __init__(self) -> None:
        self.submit = SubmitApplication()
        self.submission_failed = RecordSubmissionFailed()
        self.check = CheckSecurity()
        self.overdue = RecordCheckOverdue()
        self.pickup = AwaitPickup()

    def get_steps(self) -> StepList[VisaApplication]:
        return StepList.start_step(self.submit).other_steps(
            self.submission_failed, self.check, self.overdue, self.pickup)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            APPLICATION, STATE, CHECK_STATUS, CASE_NUMBER, PICKUP_SLOT, REVISION, PICKUP_REQUESTS)

    @rpc(lock_attributes=(PICKUP_SLOT.lock(),))
    def choose_pickup_slot(self, context: Context, slot: str) -> RPCResult[str]:
        """Traveler picks the pickup slot; only valid after approval and only once."""
        if STATE.get(context) != AWAITING_PICKUP:
            return RPCResult(f"rejected: application is {STATE.get(context)!r}, not awaiting a pickup slot")
        if PICKUP_SLOT.get(context):
            return RPCResult("rejected: a pickup slot was already chosen")
        if not slot.strip():
            return RPCResult("rejected: empty slot")
        PICKUP_SLOT.set(context, slot)
        PICKUP_REQUESTS.publish(context, slot)
        _bump(context)
        return RPCResult("accepted")

    async def handle_timeout(self, context: AsyncContext) -> StepDecision:  # type: ignore[override]
        """14-day legal limit: withdraw the consulate case and tell the traveler."""
        app = APPLICATION.get(context)
        case_number = CASE_NUMBER.get(context)
        if case_number:
            await services.withdraw_case(case_number)
        await services.notify_traveler(
            app.application_number, app.traveler,
            "Your visa application expired: it was not finished within 14 days and the consulate case was withdrawn.")
        _set_state(context, EXPIRED)
        return force_complete(EXPIRED)
