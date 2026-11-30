"""Durable visa application lifecycle and its portal and notification calls."""

import logging
import math
from dataclasses import asdict, dataclass, replace
from datetime import datetime, timedelta, timezone
from urllib.parse import quote

import httpx
from dex import (
    AsyncContext, Attribute, Channel, Context, Flow, PersistenceSchema,
    RPCResult, RetryPolicy, Step, StepDecision, StepList, StepMovement,
    StepOptions, Timer, Wait, dead_end, go_to, go_to_many, graceful_complete,
    rpc,
)

APPLICATION_LIMIT = timedelta(days=14)
CHECK_LIMIT = timedelta(days=3)
MAX_SUBMISSION_ATTEMPTS = 5
TERMINAL = frozenset({"completed", "refused", "submission failed", "expired"})
CHECKING = frozenset({"checking", "check overdue"})
LOGGER = logging.getLogger(__name__)


@dataclass(frozen=True)
class VisaApplication:
    application_number: str
    traveler: str
    documents: list[str]


@dataclass(frozen=True)
class ApplicationState:
    application_number: str
    status: str = "submitting"
    case_number: str | None = None
    check_status: str | None = None
    check_due_at: datetime | None = None
    check_overdue: bool = False
    pickup_slot: str | None = None
    submission_attempts: int = 0


@dataclass(frozen=True)
class PickupResult:
    accepted: bool
    status: str
    pickup_slot: str | None


APPLICATION = Attribute("application", VisaApplication)
STATE = Attribute("application-state", ApplicationState)
REVISION = Attribute("application-revision", int)
PICKUP = Channel("pickup-selected", str)
STATE_LOCK = (STATE.lock(),)
STATE_OPTIONS = StepOptions(execute_lock_attributes=STATE_LOCK)
HTTP_STATE_OPTIONS = StepOptions(
    execute_lock_attributes=STATE_LOCK,
    execute_method_timeout=timedelta(seconds=15),
    heartbeat_timeout=timedelta(seconds=15),
    execute_retry=RetryPolicy(maximum_attempts=3),
)
EFFECT_OPTIONS = StepOptions(
    execute_method_timeout=timedelta(seconds=15),
    heartbeat_timeout=timedelta(seconds=15),
    execute_retry=RetryPolicy(total_duration=timedelta(hours=4)),
)


def now() -> datetime:
    return datetime.now(timezone.utc)


def cutoff_reached(context: Context) -> bool:
    return now() >= context.flow_started_at + APPLICATION_LIMIT


def save(context: Context, state: ApplicationState) -> None:
    if state != STATE.get(context):
        STATE.set(context, state)
        REVISION.set(context, REVISION.get(context) + 1)


def field(response: httpx.Response, key: str) -> str:
    response.raise_for_status()
    value = response.json().get(key)
    if not isinstance(value, str) or not value:
        raise ValueError(f"Service response is missing {key}")
    return value


def case_path(case_number: str, operation: str) -> str:
    return f"/portal/cases/{quote(case_number, safe='')}/{operation}"


# dex:group group-id:submission group-label:"Submission"
# dex:explanation text:"Submit with a stable portal reference and wait durably between attempts."
class SubmitApplication(Step[VisaApplication]):
    def __init__(self, services: httpx.AsyncClient) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return HTTP_STATE_OPTIONS

    def wait_for(self, context: Context, input: VisaApplication) -> Wait:
        attempts = STATE.get(context).submission_attempts
        if attempts == 0:
            return Wait.skip_immediately()
        return Wait.until(Timer.by_duration(timedelta(seconds=2 ** (attempts - 1))))

    async def execute(self, context: AsyncContext, input: VisaApplication) -> StepDecision:
        state = STATE.get(context)
        if state.status != "submitting" or cutoff_reached(context):
            return dead_end()

        attempts = state.submission_attempts + 1
        try:
            response = await self.services.post(
                "/portal/applications", json={**asdict(input), "reference": context.flow_id}
            )
            case_number = None if response.status_code == 422 else field(response, "case_number")
        except (httpx.HTTPError, ValueError):
            LOGGER.warning("Submission attempt %d had an uncertain outcome", attempts)
            case_number = None

        if case_number is not None:
            save(context, replace(
                state, status="checking", case_number=case_number,
                check_due_at=now() + CHECK_LIMIT, submission_attempts=attempts,
            ))
            return go_to_many(
                StepMovement.of(PollSecurityCheck, "initial"),
                StepMovement.of(CheckDeadline, None),
            )

        state = replace(state, submission_attempts=attempts)
        if attempts >= MAX_SUBMISSION_ATTEMPTS and not cutoff_reached(context):
            save(context, replace(state, status="submission failed"))
            return go_to(NotifyStaff, "submission failed")
        save(context, state)
        if cutoff_reached(context):
            return dead_end()
        return go_to(SubmitApplication, input)


# dex:group group-id:security group-label:"Security check"
# dex:explanation text:"Look up the current security check and schedule another lookup while the case is open."
class PollSecurityCheck(Step[str]):
    def __init__(self, services: httpx.AsyncClient, poll_interval: timedelta) -> None:
        self.services = services
        self.poll_interval = poll_interval

    def get_step_options(self) -> StepOptions:
        return HTTP_STATE_OPTIONS

    def wait_for(self, context: Context, input: str) -> Wait:
        if input == "regular":
            return Wait.until(Timer.by_duration(self.poll_interval))
        return Wait.skip_immediately()

    async def execute(self, context: AsyncContext, input: str) -> StepDecision:
        state = STATE.get(context)
        if state.status not in CHECKING or cutoff_reached(context):
            return dead_end()
        assert state.case_number is not None
        status = state.check_status
        try:
            result = field(
                await self.services.get(case_path(state.case_number, "security-check")), "status"
            )
            if result not in {"received", "in review", "approved", "refused"}:
                raise ValueError("Unrecognized security check status")
            status = result
        except (httpx.HTTPError, ValueError):
            LOGGER.warning("Portal security check lookup failed")
        if cutoff_reached(context):
            return dead_end()

        state = replace(state, check_status=status)
        if status == "refused":
            save(context, replace(state, status="refused"))
            return graceful_complete("refused").with_canceling_steps(CheckDeadline)
        if status == "approved":
            save(context, replace(state, status="awaiting pickup"))
            return go_to(AwaitPickup, None).with_canceling_steps(CheckDeadline)
        if input == "deadline" and not state.check_overdue:
            save(context, replace(state, status="check overdue", check_overdue=True))
            return go_to_many(
                StepMovement.of(NotifyStaff, "check overdue"),
                StepMovement.of(PollSecurityCheck, "regular"),
            )
        save(context, state)
        return go_to(PollSecurityCheck, "regular")


# dex:group group-id:security group-label:"Security check"
# dex:explanation text:"Trigger a portal lookup at the three-day deadline to decide if the check is overdue."
class CheckDeadline(Step[None]):
    def get_step_options(self) -> StepOptions:
        return STATE_OPTIONS

    def wait_for(self, context: Context, input: None) -> Wait:
        due_at = STATE.get(context).check_due_at
        assert due_at is not None
        remaining = math.ceil((due_at - now()).total_seconds())
        if remaining <= 0:
            return Wait.skip_immediately()
        return Wait.until(Timer.by_duration(timedelta(seconds=remaining), condition_id="check-deadline"))

    def execute(self, context: Context, input: None) -> StepDecision:
        if STATE.get(context).status not in CHECKING or cutoff_reached(context):
            return dead_end()
        return go_to(PollSecurityCheck, "deadline").with_canceling_steps(PollSecurityCheck)


# dex:group group-id:pickup group-label:"Passport pickup"
# dex:explanation text:"Wait for the traveler to select a pickup slot and complete the run."
class AwaitPickup(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(PICKUP.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        return graceful_complete("completed")


# dex:group group-id:notifications group-label:"Notifications"
# dex:explanation text:"Notify staff after submission failure or an overdue security check is recorded."
class NotifyStaff(Step[str]):
    def __init__(self, services: httpx.AsyncClient) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return EFFECT_OPTIONS

    async def execute(self, context: AsyncContext, input: str) -> StepDecision:
        response = await self.services.post("/notifications/staff", json={
            "application_number": APPLICATION.get(context).application_number,
            "message": f"Visa application: {input}.",
        })
        response.raise_for_status()
        if input == "submission failed":
            return graceful_complete("submission failed")
        return dead_end()


# dex:group group-id:expiry group-label:"Expiry"
# dex:explanation text:"Withdraw an expired application using its committed case number."
class WithdrawCase(Step[str]):
    def __init__(self, services: httpx.AsyncClient) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return EFFECT_OPTIONS

    async def execute(self, context: AsyncContext, input: str) -> StepDecision:
        response = await self.services.post(case_path(input, "withdrawal"), json={})
        response.raise_for_status()
        return dead_end()


# dex:group group-id:expiry group-label:"Expiry"
# dex:explanation text:"Notify the traveler that the application expired and finish the run after cleanup."
class NotifyTraveler(Step[None]):
    def __init__(self, services: httpx.AsyncClient) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return EFFECT_OPTIONS

    async def execute(self, context: AsyncContext, input: None) -> StepDecision:
        application = APPLICATION.get(context)
        response = await self.services.post("/notifications/travelers", json={
            "application_number": application.application_number,
            "traveler": application.traveler,
            "message": "Your visa application expired.",
        })
        response.raise_for_status()
        return graceful_complete("expired")


class VisaApplicationFlow(Flow[VisaApplication]):
    def __init__(self, services: httpx.AsyncClient, poll_interval: timedelta) -> None:
        self.submit = SubmitApplication(services)
        self.poll = PollSecurityCheck(services, poll_interval)
        self.check_deadline = CheckDeadline()
        self.await_pickup = AwaitPickup()
        self.notify_staff = NotifyStaff(services)
        self.withdraw_case = WithdrawCase(services)
        self.notify_traveler = NotifyTraveler(services)

    def get_steps(self) -> StepList[VisaApplication]:
        return StepList.start_step(self.submit).other_steps(
            self.poll, self.check_deadline, self.await_pickup, self.notify_staff,
            self.withdraw_case, self.notify_traveler,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(APPLICATION, STATE, REVISION, PICKUP)

    @rpc(lock_attributes=STATE_LOCK)
    def select_pickup(self, context: Context, input: str) -> RPCResult[PickupResult]:
        state = STATE.get(context)
        slot = input.strip()
        if state.status == "completed" and state.pickup_slot == slot:
            return RPCResult(PickupResult(True, state.status, slot))
        if state.status != "awaiting pickup" or not slot or cutoff_reached(context):
            return RPCResult(PickupResult(False, state.status, state.pickup_slot))
        save(context, replace(state, status="completed", pickup_slot=slot))
        PICKUP.publish(context, slot)
        return RPCResult(PickupResult(True, "completed", slot))

    def handle_timeout(self, context: Context) -> StepDecision:
        state = STATE.get(context)
        if state.status in TERMINAL:
            return dead_end()
        save(context, replace(state, status="expired"))
        if state.case_number is None:
            return go_to(NotifyTraveler, None).with_canceling_steps(
                SubmitApplication, PollSecurityCheck, CheckDeadline, AwaitPickup,
            )
        return go_to_many(
            StepMovement.of(WithdrawCase, state.case_number),
            StepMovement.of(NotifyTraveler, None),
        ).with_canceling_steps(SubmitApplication, PollSecurityCheck, CheckDeadline, AwaitPickup)
