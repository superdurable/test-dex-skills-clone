from collections.abc import Generator
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime, timedelta
from hashlib import sha256
from math import ceil

from dex import (
    Attribute,
    Channel,
    Context,
    Flow,
    PersistenceSchema,
    RPCResult,
    RetryPolicy,
    Step,
    StepDecision,
    StepList,
    StepMovement,
    StepOptions,
    StepOutput,
    Timer,
    Wait,
    dead_end,
    force_complete,
    force_fail,
    go_to,
    go_to_many,
    graceful_complete,
    heartbeat,
    rpc,
)

from .services import Services, SubmissionRefused

APPLICATION_LIMIT = timedelta(days=14)
CHECK_LIMIT = timedelta(days=3)
TERMINAL_STATUSES = {"submission failed", "refused", "completed", "expired"}


@dataclass(frozen=True)
class Application:
    application_number: str
    traveler: str
    documents: list[str] = field(default_factory=list)


@dataclass(frozen=True)
class ApplicationState:
    application_number: str
    status: str = "submitting"
    case_number: str | None = None
    check_status: str | None = None
    check_overdue: bool = False
    pickup_slot: str | None = None
    revision: int = 1


@dataclass(frozen=True)
class SubmissionResult:
    case_number: str | None = None
    accepted_at: datetime | None = None


@dataclass(frozen=True)
class SlotReply:
    accepted: bool
    reason: str = ""


APPLICATION = Attribute("application", Application)
STATE = Attribute("application-state", ApplicationState, writes_require_lock=True)
REVISION = Attribute("application-revision", int, plaintext=True, writes_require_lock=STATE)
PICKUP_SELECTED = Channel("pickup-selected", type(None))


def application_flow_id(application_number: str) -> str:
    return "visa-" + sha256(application_number.encode()).hexdigest()


def update_state(context: Context, **changes: object) -> ApplicationState:
    state = STATE.get(context)
    updated = replace(state, revision=state.revision + 1, **changes)
    STATE.set(context, updated)
    REVISION.set(context, updated.revision)
    return updated


def past_legal_deadline(context: Context) -> bool:
    return datetime.now(UTC) >= context.flow_started_at + APPLICATION_LIMIT


# dex:group group-id:submission group-label:"Submission"
# dex:explanation text:"Submit with a stable portal reference and retry up to five times."
class SubmitApplication(Step[Application]):
    def __init__(self, services: Services) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=20),
            execute_retry=RetryPolicy(maximum_attempts=5),
        ).on_execute_failure_proceed_to(HandleSubmissionFailure)

    def execute(
        self, context: Context, input: Application
    ) -> Generator[StepOutput, None, StepDecision]:
        if STATE.get(context).status == "expired" or past_legal_deadline(context):
            # A replay can recover an accepted case whose response or commit was lost.
            if context.get_last_heartbeat_value(str) != "submission in flight":
                return go_to(RecordSubmission, SubmissionResult())

        yield heartbeat("submission in flight")
        try:
            case_number = self.services.submit(
                application_flow_id(input.application_number),
                input.application_number,
                input.traveler,
                input.documents,
            )
        except SubmissionRefused:
            yield heartbeat("submission refused")
            raise
        return go_to(RecordSubmission, SubmissionResult(case_number, datetime.now(UTC)))


# dex:group group-id:submission group-label:"Submission"
# dex:explanation text:"Settle the submission once its retry policy is exhausted."
class HandleSubmissionFailure(Step[Application]):
    def execute(self, context: Context, input: Application) -> StepDecision:
        return go_to(RecordSubmission, SubmissionResult())


# dex:group group-id:submission group-label:"Submission"
# dex:explanation text:"Record the case number or submission failure and advance the application."
class RecordSubmission(Step[SubmissionResult]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE.lock(),))

    def execute(self, context: Context, input: SubmissionResult) -> StepDecision:
        if STATE.get(context).status == "expired" or past_legal_deadline(context):
            update_state(context, status="expired", case_number=input.case_number)
            if input.case_number is None:
                return go_to(NotifyTraveler, None)
            return go_to(WithdrawCase, None)
        if input.case_number is None:
            update_state(context, status="submission failed")
            return go_to(NotifyStaff, "submission failed")

        assert input.accepted_at is not None
        update_state(context, status="security check", case_number=input.case_number)
        return go_to_many(
            StepMovement.of(PollSecurityCheck, True),
            StepMovement.of(CheckDeadline, input.accepted_at + CHECK_LIMIT),
        )


# dex:group group-id:security-check group-label:"Security check"
# dex:explanation text:"Ask the consulate for the latest security check status."
class PollSecurityCheck(Step[bool]):
    def __init__(self, services: Services, interval: timedelta) -> None:
        self.services = services
        self.interval = interval

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=20),
            execute_retry=RetryPolicy(maximum_attempts=3),
        ).on_execute_failure_proceed_to(ResumeSecurityCheck)

    def wait_for(self, context: Context, input: bool) -> Wait:
        if input:
            return Wait.skip_immediately()
        return Wait.until(Timer.by_duration(self.interval, condition_id="next-check"))

    def execute(self, context: Context, input: bool) -> StepDecision:
        state = STATE.get(context)
        if state.status == "expired" or past_legal_deadline(context):
            return dead_end()
        assert state.case_number is not None
        status = self.services.check_status(state.case_number)
        if status == state.check_status:
            return go_to(PollSecurityCheck, False)
        return go_to(RecordSecurityCheck, status)


# dex:group group-id:security-check group-label:"Security check"
# dex:explanation text:"Schedule the next lookup when the portal cannot be reached."
class ResumeSecurityCheck(Step[bool]):
    def execute(self, context: Context, input: bool) -> StepDecision:
        return go_to(PollSecurityCheck, False)


# dex:group group-id:security-check group-label:"Security check"
# dex:explanation text:"Preserve the observed status and open pickup selection after approval."
class RecordSecurityCheck(Step[str]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE.lock(),))

    def execute(self, context: Context, input: str) -> StepDecision:
        if STATE.get(context).status == "expired" or past_legal_deadline(context):
            return dead_end()
        if input == "refused":
            state = update_state(context, status="refused", check_status=input)
            return graceful_complete(state).with_canceling_steps(CheckDeadline)
        if input == "approved":
            update_state(context, status="awaiting pickup slot", check_status=input)
            return go_to(AwaitPickup, None).with_canceling_steps(CheckDeadline)
        update_state(context, check_status=input)
        return go_to(PollSecurityCheck, False)


# dex:group group-id:security-check group-label:"Security check"
# dex:explanation text:"Escalate an unfinished check three days after the consulate accepted it."
class CheckDeadline(Step[datetime]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE.lock(),))

    def wait_for(self, context: Context, input: datetime) -> Wait:
        seconds = max(0, ceil((input - datetime.now(UTC)).total_seconds()))
        return Wait.until(Timer.by_duration(timedelta(seconds=seconds), condition_id="check-deadline"))

    def execute(self, context: Context, input: datetime) -> StepDecision:
        if STATE.get(context).status != "security check" or past_legal_deadline(context):
            return dead_end()
        update_state(context, status="check overdue", check_overdue=True)
        return go_to(NotifyStaff, "check overdue")


# dex:group group-id:notifications group-label:"Notifications"
# dex:explanation text:"Notify agency staff about an exhausted submission or an overdue check."
class NotifyStaff(Step[str]):
    def __init__(self, services: Services) -> None:
        self.services = services

    def execute(self, context: Context, input: str) -> StepDecision:
        state = STATE.get(context)
        self.services.notify_staff(state.application_number, f"Visa application {input}.")
        if input == "submission failed":
            return graceful_complete(state)
        return dead_end()


# dex:group group-id:pickup group-label:"Passport pickup"
# dex:explanation text:"Wait for the traveler to select a passport pickup slot."
class AwaitPickup(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(PICKUP_SELECTED.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        return graceful_complete(STATE.get(context))


# dex:group group-id:expiry group-label:"Expiry"
# dex:explanation text:"Withdraw the expired application by its consulate case number."
class WithdrawCase(Step[None]):
    def __init__(self, services: Services) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(seconds=20)).on_execute_failure_proceed_to(
            NotifyTraveler
        )

    def execute(self, context: Context, input: None) -> StepDecision:
        case_number = STATE.get(context).case_number
        assert case_number is not None
        self.services.withdraw(case_number)
        return go_to(NotifyTraveler, None)


# dex:group group-id:expiry group-label:"Expiry"
# dex:explanation text:"Notify the traveler that the application expired."
class NotifyTraveler(Step[None]):
    def __init__(self, services: Services) -> None:
        self.services = services

    def execute(self, context: Context, input: None) -> StepDecision:
        application = APPLICATION.get(context)
        self.services.notify_traveler(
            application.application_number, application.traveler, "Visa application expired."
        )
        if context.recovery_error is not None:
            return force_fail("Application expired and the consulate withdrawal could not be confirmed")
        return force_complete(STATE.get(context))


class VisaApplicationFlow(Flow[Application]):
    def __init__(self, services: Services, poll_interval: timedelta) -> None:
        self.submit = SubmitApplication(services)
        self.handle_submission_failure = HandleSubmissionFailure()
        self.record_submission = RecordSubmission()
        self.poll = PollSecurityCheck(services, poll_interval)
        self.resume_poll = ResumeSecurityCheck()
        self.record_check = RecordSecurityCheck()
        self.check_deadline = CheckDeadline()
        self.notify_staff = NotifyStaff(services)
        self.await_pickup = AwaitPickup()
        self.withdraw = WithdrawCase(services)
        self.notify_traveler = NotifyTraveler(services)

    def get_steps(self) -> StepList[Application]:
        return StepList.start_step(self.submit).other_steps(
            self.handle_submission_failure,
            self.record_submission,
            self.poll,
            self.resume_poll,
            self.record_check,
            self.check_deadline,
            self.notify_staff,
            self.await_pickup,
            self.withdraw,
            self.notify_traveler,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(APPLICATION, STATE, REVISION, PICKUP_SELECTED)

    def handle_timeout(self, context: Context) -> StepDecision:
        state = STATE.get(context)
        if state.status in TERMINAL_STATUSES:
            return dead_end()

        update_state(context, status="expired")
        if state.status == "submitting":
            return dead_end()
        return go_to(WithdrawCase, None).with_canceling_steps(
            PollSecurityCheck, ResumeSecurityCheck, RecordSecurityCheck, CheckDeadline, AwaitPickup
        )

    @rpc(lock_attributes=(STATE.lock(),))
    def select_pickup_slot(self, context: Context, slot: str) -> RPCResult[SlotReply]:
        slot = slot.strip()
        state = STATE.get(context)
        if not slot:
            return RPCResult(SlotReply(False, "A pickup slot is required."))
        if state.status == "completed" and state.pickup_slot == slot:
            return RPCResult(SlotReply(True))
        if state.status != "awaiting pickup slot" or past_legal_deadline(context):
            return RPCResult(SlotReply(False, "This application is outside the pickup selection window."))
        update_state(context, status="completed", pickup_slot=slot)
        PICKUP_SELECTED.publish(context, None)
        return RPCResult(SlotReply(True))
