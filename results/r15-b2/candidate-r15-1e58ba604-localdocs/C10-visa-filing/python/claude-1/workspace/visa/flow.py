"""Visa application Flow. Flow ID == application number."""
from dataclasses import dataclass, field
from datetime import timedelta

from dex import (
    Attribute, Channel, Context, Flow, PersistenceSchema, RPCResult, RetryPolicy, Step,
    StepDecision, StepList, StepMovement, StepOptions, Timer, Wait, dead_end, force_complete,
    go_to, go_to_many, graceful_complete, rpc,
)

from . import services

CHECK_DEADLINE = timedelta(days=3)
APPLICATION_DEADLINE = timedelta(days=14)
SUBMIT_ATTEMPTS = 5
FIRST_POLL = timedelta(seconds=5)
MAX_POLL = timedelta(minutes=15)

# Application states
SUBMITTING = "submitting"
IN_CHECK = "security check"
AWAITING_SLOT = "awaiting pickup slot"
COMPLETED = "completed"
SUBMISSION_FAILED = "submission failed"
CHECK_OVERDUE = "check overdue"
REFUSED = "refused"
EXPIRED = "expired"

STATUS = Attribute("status", str)
CHECK_STATUS = Attribute("check-status", str)
CASE_NUMBER = Attribute("case-number", str)
PICKUP_SLOT = Attribute("pickup-slot", str)
TRAVELER = Attribute("traveler", str)
VERSION = Attribute("version", int)  # bumped on every visible change; lets watchers wait for updates
SLOT_CHOSEN = Channel("slot-chosen", str)


@dataclass(frozen=True)
class ApplicationRequest:
    application_number: str
    traveler: str
    documents: list[str] = field(default_factory=list)


@dataclass(frozen=True)
class CaseRef:
    case_number: str
    traveler: str


@dataclass(frozen=True)
class PollInput:
    case_number: str
    round: int = 0


@dataclass(frozen=True)
class StaffNotice:
    message: str
    outcome: str


def _bump(context: Context) -> None:
    VERSION.set(context, VERSION.get(context) + 1)


def record(context: Context, status: str | None = None, check_status: str | None = None) -> None:
    changed = False
    if status is not None and status != STATUS.get(context):
        STATUS.set(context, status)
        changed = True
    if check_status is not None and check_status != CHECK_STATUS.get(context):
        CHECK_STATUS.set(context, check_status)
        changed = True
    if changed:
        _bump(context)


class NotifyStaff(Step[StaffNotice]):
    def execute(self, context: Context, input: StaffNotice) -> StepDecision:
        services.notify_staff(context.flow_id, input.message)
        return graceful_complete(input.outcome)


class SubmissionFailed(Step[ApplicationRequest]):
    """Failure route of SubmitApplication: runs after the 5th refused try."""

    def execute(self, context: Context, input: ApplicationRequest) -> StepDecision:
        record(context, status=SUBMISSION_FAILED)
        return go_to(NotifyStaff, StaffNotice(
            f"Submission to the consulate portal failed after {SUBMIT_ATTEMPTS} tries.", SUBMISSION_FAILED))


class SubmitApplication(Step[ApplicationRequest]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_retry=RetryPolicy(maximum_attempts=SUBMIT_ATTEMPTS),
        ).on_execute_failure_proceed_to(SubmissionFailed)

    def execute(self, context: Context, input: ApplicationRequest) -> StepDecision:
        # The portal deduplicates on the reference, so retries/overlaps are one submission.
        case = services.submit_application(
            f"visa-{input.application_number}", input.application_number, input.traveler, input.documents)
        CASE_NUMBER.set(context, case)
        record(context, status=IN_CHECK)
        return go_to_many(
            StepMovement.of(CheckSecurity, PollInput(case, 0)),
            StepMovement.of(OverdueWatch, CaseRef(case, input.traveler)),
        )


class CheckSecurity(Step[PollInput]):
    def wait_for(self, context: Context, input: PollInput) -> Wait:
        if input.round == 0:
            return Wait.skip_immediately()
        secs = min(FIRST_POLL.total_seconds() * 2 ** (input.round - 1), MAX_POLL.total_seconds())
        return Wait.until(Timer.by_duration(timedelta(seconds=secs)))

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(minutes=1))

    def execute(self, context: Context, input: PollInput) -> StepDecision:
        status = services.check_status(input.case_number)
        if status == "approved":
            record(context, status=AWAITING_SLOT, check_status=status)
            return go_to(ChoosePickupSlot, None).with_canceling_steps(OverdueWatch)
        if status == "refused":
            record(context, status=REFUSED, check_status=status)
            return graceful_complete(REFUSED).with_canceling_steps(OverdueWatch)
        record(context, check_status=status)
        return go_to(CheckSecurity, PollInput(input.case_number, input.round + 1))


class OverdueWatch(Step[CaseRef]):
    """Fires when the security check has not finished within 3 days."""

    def wait_for(self, context: Context, input: CaseRef) -> Wait:
        return Wait.until(Timer.by_duration(CHECK_DEADLINE))

    def execute(self, context: Context, input: CaseRef) -> StepDecision:
        record(context, status=CHECK_OVERDUE)
        return go_to(NotifyStaff, StaffNotice(
            f"Security check for case {input.case_number} not finished within 3 days.", CHECK_OVERDUE,
        )).with_canceling_steps(CheckSecurity)


class ChoosePickupSlot(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(SLOT_CHOSEN.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        slot = SLOT_CHOSEN.results(context)[0]
        PICKUP_SLOT.set(context, slot)
        record(context, status=COMPLETED)
        return graceful_complete(COMPLETED)


class VisaApplicationFlow(Flow[ApplicationRequest]):
    def __init__(self) -> None:
        self.submit = SubmitApplication()
        self.submission_failed = SubmissionFailed()
        self.check = CheckSecurity()
        self.overdue = OverdueWatch()
        self.notify_staff = NotifyStaff()
        self.pickup = ChoosePickupSlot()

    def get_steps(self) -> StepList[ApplicationRequest]:
        return StepList.start_step(self.submit).other_steps(
            self.submission_failed, self.check, self.overdue, self.notify_staff, self.pickup)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATUS, CHECK_STATUS, CASE_NUMBER, PICKUP_SLOT, TRAVELER, VERSION, SLOT_CHOSEN)

    @rpc(timeout=timedelta(seconds=10), lock_attributes=(PICKUP_SLOT.lock(),))
    def choose_pickup_slot(self, context: Context, slot: str) -> RPCResult[bool]:
        """Traveler picks a pickup slot; accepted only once, and only after approval."""
        if STATUS.get(context) != AWAITING_SLOT or PICKUP_SLOT.get(context):
            return RPCResult(False)
        PICKUP_SLOT.set(context, slot)
        SLOT_CHOSEN.publish(context, slot)
        return RPCResult(True)

    def handle_timeout(self, context: Context) -> StepDecision:
        """14-day limit: withdraw the case, notify the traveler, close as expired."""
        case = CASE_NUMBER.get(context)
        if case:
            services.withdraw_case(case)  # idempotent at the portal
        services.notify_traveler(
            context.flow_id, TRAVELER.get(context),
            "Your visa application expired after 14 days and the consulate case was withdrawn.")
        record(context, status=EXPIRED)
        return force_complete(EXPIRED)
