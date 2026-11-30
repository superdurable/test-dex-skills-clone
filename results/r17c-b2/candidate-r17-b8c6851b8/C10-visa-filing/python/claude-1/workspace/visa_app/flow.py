"""Visa application process as a Dex Flow."""
import os
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone

from dex import (
    AsyncContext, Attribute, Channel, Context, Flow, FlowConfig, PersistenceSchema, RetryPolicy,
    RPCResult, Step, StepDecision, StepList, StepOptions, Timer, Wait, force_complete,
    go_to, rpc,
)

from . import services

# Overall application state values.
SUBMITTING = "submitting"
SUBMISSION_FAILED = "submission failed"
CHECK_PENDING = "security check pending"
CHECK_OVERDUE = "check overdue"
REFUSED = "refused"
AWAITING_SLOT = "awaiting pickup slot"
COMPLETED = "completed"
EXPIRED = "expired"

# Legal limit: 14 days (VISA_FLOW_DEADLINE_SECONDS only shortens it for testing).
FLOW_DEADLINE = timedelta(seconds=int(os.environ.get("VISA_FLOW_DEADLINE_SECONDS", 14 * 86400)))
CHECK_DEADLINE = timedelta(days=3)
POLL_START = 5       # seconds; poll interval doubles up to POLL_MAX
POLL_MAX = 600


@dataclass(frozen=True)
class ApplicationInput:
    application_number: str
    traveler: str
    documents: list[str] = field(default_factory=list)


@dataclass(frozen=True)
class Polling:
    case_number: str
    deadline_epoch: int      # when the security check counts as overdue
    attempt: int = 0


@dataclass(frozen=True)
class Result:
    status: str
    case_number: str = ""
    pickup_slot: str = ""


# Attributes (plain scalars so they can be awaited with attribute-match waits).
STATUS = Attribute("application-status", str)        # overall state
CHECK_STATUS = Attribute("check-status", str)        # consulate check: received / in review / approved / refused
CASE_NUMBER = Attribute("case-number", str)
TRAVELER = Attribute("traveler", str)
APP_NUMBER = Attribute("application-number", str)
PICKUP_SLOT = Attribute("pickup-slot", str)
SLOTS = Channel("pickup-slot-requests", str)


def _ref(app_no: str) -> str:
    # Stable across retries/attempts/runs of this application: the portal dedups on it.
    return f"visa-submit-{app_no}"


class SubmissionFailed(Step[ApplicationInput]):
    async def execute(self, context: AsyncContext, input: ApplicationInput) -> StepDecision:  # type: ignore[override]
        STATUS.set(context, SUBMISSION_FAILED)
        await services.notify_staff(input.application_number, "Visa submission failed after 5 tries")
        return force_complete(Result(SUBMISSION_FAILED))


class SubmitApplication(Step[ApplicationInput]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_retry=RetryPolicy(
                maximum_attempts=5, initial_interval=timedelta(seconds=1),
                backoff_coefficient=2.0, maximum_interval=timedelta(seconds=30)),
        ).on_execute_failure_proceed_to(SubmissionFailed)

    async def execute(self, context: AsyncContext, input: ApplicationInput) -> StepDecision:  # type: ignore[override]
        case = await services.submit_application(
            _ref(input.application_number), input.application_number, input.traveler, input.documents)
        CASE_NUMBER.set(context, case)
        STATUS.set(context, CHECK_PENDING)
        CHECK_STATUS.set(context, "received")
        deadline = int(datetime.now(timezone.utc).timestamp() + CHECK_DEADLINE.total_seconds())
        return go_to(CheckSecurity, Polling(case, deadline))


class CheckOverdue(Step[Polling]):
    async def execute(self, context: AsyncContext, input: Polling) -> StepDecision:  # type: ignore[override]
        STATUS.set(context, CHECK_OVERDUE)
        await services.notify_staff(APP_NUMBER.get(context), "Security check overdue (3 days)")
        return force_complete(Result(CHECK_OVERDUE, input.case_number))


class CheckSecurity(Step[Polling]):
    """One status lookup per Execute; a Timer paces the loop."""

    def wait_for(self, context: Context, input: Polling) -> Wait:
        if input.attempt == 0:
            return Wait.skip_immediately()
        remaining = input.deadline_epoch - int(datetime.now(timezone.utc).timestamp())
        interval = min(POLL_MAX, POLL_START * 2 ** min(input.attempt - 1, 10))
        return Wait.until(Timer.by_duration(timedelta(seconds=max(1, min(interval, remaining)))))

    async def execute(self, context: AsyncContext, input: Polling) -> StepDecision:  # type: ignore[override]
        status = await services.check_status(input.case_number)
        if status != CHECK_STATUS.get(context):
            CHECK_STATUS.set(context, status)
        if status == "approved":
            STATUS.set(context, AWAITING_SLOT)
            return go_to(AwaitPickupSlot, input.case_number)
        if status == "refused":
            STATUS.set(context, REFUSED)
            return force_complete(Result(REFUSED, input.case_number))
        if datetime.now(timezone.utc).timestamp() >= input.deadline_epoch:
            return go_to(CheckOverdue, input)
        return go_to(CheckSecurity, Polling(input.case_number, input.deadline_epoch, input.attempt + 1))


class AwaitPickupSlot(Step[str]):
    def wait_for(self, context: Context, input: str) -> Wait:
        return Wait.until(SLOTS.for_one())

    def execute(self, context: Context, input: str) -> StepDecision:
        slot = SLOTS.results(context)[0]
        PICKUP_SLOT.set(context, slot)
        STATUS.set(context, COMPLETED)
        return force_complete(Result(COMPLETED, input, slot))


class VisaApplicationFlow(Flow[ApplicationInput]):
    def __init__(self) -> None:
        self.submit = SubmitApplication()
        self.submission_failed = SubmissionFailed()
        self.check = CheckSecurity()
        self.overdue = CheckOverdue()
        self.pickup = AwaitPickupSlot()

    def get_steps(self) -> StepList[ApplicationInput]:
        return StepList.start_step(self.submit).other_steps(
            self.submission_failed, self.check, self.overdue, self.pickup)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            STATUS, CHECK_STATUS, CASE_NUMBER, TRAVELER, APP_NUMBER, PICKUP_SLOT, SLOTS)

    async def handle_timeout(self, context: AsyncContext) -> StepDecision:  # type: ignore[override]
        """14-day legal limit: anything still running is expired."""
        app_no, traveler, case = APP_NUMBER.get(context), TRAVELER.get(context), CASE_NUMBER.get(context)
        if case:
            await services.withdraw_case(case)
        STATUS.set(context, EXPIRED)
        await services.notify_traveler(app_no, traveler, "Your visa application expired and was withdrawn")
        return force_complete(Result(EXPIRED, case))

    @rpc
    def choose_pickup_slot(self, context: Context, slot: str) -> RPCResult[bool]:
        """Traveler picks a passport pickup slot; only valid after approval."""
        if STATUS.get(context) != AWAITING_SLOT:
            return RPCResult(False)
        SLOTS.publish(context, slot)
        return RPCResult(True)
