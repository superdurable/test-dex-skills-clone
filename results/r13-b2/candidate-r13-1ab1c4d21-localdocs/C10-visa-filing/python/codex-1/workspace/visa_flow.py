"""Durable visa application process."""

import math
from dataclasses import dataclass, replace
from datetime import datetime, timedelta, timezone
from urllib.parse import quote

import httpx
from dex import (
    AsyncContext, Attribute, Channel, Context, Flow, PersistenceSchema, RetryPolicy,
    RPCResult, Step, StepDecision, StepList, StepMovement, StepOptions, Timer, Wait,
    dead_end, force_complete, go_to, go_to_many, graceful_complete, rpc,
)

APPLICATION_LIMIT = timedelta(days=14)
CHECK_LIMIT = timedelta(days=3)
PROVIDER_TIMEOUT = timedelta(seconds=15)
FINAL_CHECK_STATUSES = {"approved", "refused"}
CHECK_STATUSES = {"received", "in review", *FINAL_CHECK_STATUSES}
STAFF_MESSAGES = {
    "submission failed": "The consulate submission failed after five attempts.",
    "check overdue": "The consulate security check is still pending after three days.",
}


@dataclass(frozen=True)
class Application:
    application_number: str
    traveler: str
    documents: list[str]


@dataclass(frozen=True)
class ApplicationState:
    application_number: str
    status: str = "submitting"
    case_number: str | None = None
    check_status: str | None = None
    check_due_at: str | None = None
    check_overdue: bool = False
    pickup_slot: str | None = None
    withdrawn: bool = False
    traveler_notification_id: str | None = None


@dataclass(frozen=True)
class PickupReply:
    accepted: bool
    message: str


APPLICATION = Attribute("application", Application)
STATE = Attribute("application-state", ApplicationState)
REVISION = Attribute("state-revision", int)
PICKUP = Channel("pickup-selection", str)
STATE_LOCK = STATE.lock()


def now() -> datetime:
    return datetime.now(timezone.utc)


def past_application_cutoff(context: Context) -> bool:
    return now() >= context.flow_started_at + APPLICATION_LIMIT


def update_state(context: Context, **changes: object) -> None:
    current = STATE.get(context)
    updated = replace(current, **changes)
    if updated != current:
        STATE.set(context, updated)
        REVISION.set(context, REVISION.get(context) + 1)


class Services:
    def __init__(self, http: httpx.AsyncClient):
        self.http = http

    async def request(self, method: str, path: str, **kwargs) -> dict:
        response = await self.http.request(method, path, **kwargs)
        response.raise_for_status()
        return response.json()

    async def submit(self, application: Application, reference: str) -> str:
        result = await self.request("POST", "portal/applications", json={
            "reference": reference,
            "application_number": application.application_number,
            "traveler": application.traveler,
            "documents": application.documents,
        })
        return result["case_number"]

    async def get_check(self, case_number: str) -> str:
        case = quote(case_number, safe="")
        result = await self.request("GET", f"portal/cases/{case}/security-check")
        status = result["status"]
        if status not in CHECK_STATUSES:
            raise ValueError("Unknown consulate security check status")
        return status

    async def withdraw(self, case_number: str) -> None:
        case = quote(case_number, safe="")
        await self.request("POST", f"portal/cases/{case}/withdrawal")

    async def notify_staff(self, application_number: str, reason: str) -> None:
        await self.request("POST", "notifications/staff", json={
            "application_number": application_number,
            "message": STAFF_MESSAGES[reason],
        })

    async def notify_traveler(self, application: Application) -> str:
        result = await self.request("POST", "notifications/travelers", json={
            "application_number": application.application_number,
            "traveler": application.traveler,
            "message": "Your visa application expired after 14 days.",
        })
        return result["notification_id"]


# dex:group group-id:submission group-label:"Submission"
# dex:explanation text:"Submit to the consulate with a stable reference and retry up to five times."
class SubmitApplication(Step[Application]):
    def __init__(self, services: Services):
        self.services = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=PROVIDER_TIMEOUT,
            execute_retry=RetryPolicy(maximum_attempts=5),
            execute_lock_attributes=(STATE_LOCK,),
        ).on_execute_failure_proceed_to(RecordSubmissionFailure)

    async def execute(self, context: AsyncContext, input: Application) -> StepDecision:
        if past_application_cutoff(context):
            return dead_end()
        case_number = await self.services.submit(input, context.flow_id)
        update_state(
            context,
            status="security check",
            case_number=case_number,
            check_due_at=(now() + CHECK_LIMIT).isoformat(),
        )
        return go_to_many(
            StepMovement.of(PollSecurityCheck, True),
            StepMovement.of(CheckDeadline, None),
        )


# dex:group group-id:submission group-label:"Submission"
# dex:explanation text:"Record an unsuccessful submission and schedule its staff notice."
class RecordSubmissionFailure(Step[Application]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE_LOCK,))

    def execute(self, context: Context, input: Application) -> StepDecision:
        if past_application_cutoff(context):
            return dead_end()
        update_state(context, status="submission failed")
        return go_to(NotifyStaff, "submission failed")


# dex:group group-id:check group-label:"Security check"
# dex:explanation text:"Look up the current check status and wait durably between lookups."
class PollSecurityCheck(Step[bool]):
    def __init__(self, services: Services, poll_interval: timedelta):
        self.services = services
        self.poll_interval = poll_interval

    def wait_for(self, context: Context, input: bool) -> Wait:
        if input:
            return Wait.skip_immediately()
        return Wait.until(Timer.by_duration(self.poll_interval, condition_id="next-lookup"))

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=PROVIDER_TIMEOUT,
            execute_retry=RetryPolicy(maximum_attempts=1),
            execute_lock_attributes=(STATE_LOCK,),
        ).on_execute_failure_proceed_to(ResumePolling)

    async def execute(self, context: AsyncContext, input: bool) -> StepDecision:
        if past_application_cutoff(context):
            return dead_end()
        state = STATE.get(context)
        status = await self.services.get_check(state.case_number)
        if past_application_cutoff(context):
            return dead_end()
        if status in FINAL_CHECK_STATUSES:
            if not state.check_overdue and now() >= datetime.fromisoformat(state.check_due_at):
                # Let the deadline Step record and schedule the escalation first.
                return go_to(PollSecurityCheck, False)
            if status == "refused":
                update_state(context, status="refused", check_status=status)
                return graceful_complete("refused").with_canceling_steps(CheckDeadline)
            update_state(context, status="awaiting pickup slot", check_status=status)
            return go_to(AwaitPickup, None).with_canceling_steps(CheckDeadline)
        update_state(context, check_status=status)
        return go_to(PollSecurityCheck, False)


# dex:group group-id:check group-label:"Security check"
# dex:explanation text:"Resume periodic lookups after an unsuccessful status request."
class ResumePolling(Step[bool]):
    def execute(self, context: Context, input: bool) -> StepDecision:
        if past_application_cutoff(context):
            return dead_end()
        return go_to(PollSecurityCheck, False)


# dex:group group-id:check group-label:"Security check"
# dex:explanation text:"Mark a still-pending security check overdue at the three-day cutoff."
class CheckDeadline(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        due_at = datetime.fromisoformat(STATE.get(context).check_due_at)
        seconds_left = math.ceil((due_at - now()).total_seconds())
        if seconds_left <= 0:
            return Wait.skip_immediately()
        return Wait.until(Timer.by_duration(timedelta(seconds=seconds_left), condition_id="check-deadline"))

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE_LOCK,))

    def execute(self, context: Context, input: None) -> StepDecision:
        state = STATE.get(context)
        if past_application_cutoff(context) or state.check_status in FINAL_CHECK_STATUSES:
            return dead_end()
        update_state(context, status="check overdue", check_overdue=True)
        return go_to(NotifyStaff, "check overdue")


# dex:group group-id:notifications group-label:"Notifications"
# dex:explanation text:"Notify staff of a submission failure or overdue security check."
class NotifyStaff(Step[str]):
    def __init__(self, services: Services):
        self.services = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=PROVIDER_TIMEOUT,
        ).on_execute_failure_proceed_to(RetryStaffNotice)

    async def execute(self, context: AsyncContext, input: str) -> StepDecision:
        if past_application_cutoff(context):
            return dead_end()
        await self.services.notify_staff(STATE.get(context).application_number, input)
        if input == "submission failed":
            return graceful_complete(input)
        return dead_end()


# dex:group group-id:notifications group-label:"Notifications"
# dex:explanation text:"Wait before resuming delivery of a staff notice after retries are exhausted."
class RetryStaffNotice(Step[str]):
    def wait_for(self, context: Context, input: str) -> Wait:
        return Wait.until(Timer.by_duration(timedelta(minutes=5)))

    def execute(self, context: Context, input: str) -> StepDecision:
        return go_to(NotifyStaff, input)


# dex:group group-id:pickup group-label:"Passport pickup"
# dex:explanation text:"Wait until the traveler records a pickup slot."
class AwaitPickup(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(PICKUP.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        return graceful_complete("completed")


# dex:group group-id:expiration group-label:"Expiration"
# dex:explanation text:"Withdraw the case recorded for the expired application."
class WithdrawCase(Step[None]):
    def __init__(self, services: Services):
        self.services = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=PROVIDER_TIMEOUT,
        ).on_execute_failure_proceed_to(RetryWithdrawal)

    async def execute(self, context: AsyncContext, input: None) -> StepDecision:
        case_number = STATE.get(context).case_number
        if case_number:
            await self.services.withdraw(case_number)
            update_state(context, withdrawn=True)
        return go_to(NotifyTraveler, None)


# dex:group group-id:expiration group-label:"Expiration"
# dex:explanation text:"Wait before resuming withdrawal after retries are exhausted."
class RetryWithdrawal(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(Timer.by_duration(timedelta(minutes=5)))

    def execute(self, context: Context, input: None) -> StepDecision:
        return go_to(WithdrawCase, None)


# dex:group group-id:expiration group-label:"Expiration"
# dex:explanation text:"Notify the traveler that their application expired."
class NotifyTraveler(Step[None]):
    def __init__(self, services: Services):
        self.services = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=PROVIDER_TIMEOUT,
        ).on_execute_failure_proceed_to(RetryTravelerNotice)

    async def execute(self, context: AsyncContext, input: None) -> StepDecision:
        notification_id = await self.services.notify_traveler(APPLICATION.get(context))
        update_state(context, traveler_notification_id=notification_id)
        return force_complete("expired")


# dex:group group-id:expiration group-label:"Expiration"
# dex:explanation text:"Wait before resuming delivery of the expiration notice after retries are exhausted."
class RetryTravelerNotice(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(Timer.by_duration(timedelta(minutes=5)))

    def execute(self, context: Context, input: None) -> StepDecision:
        return go_to(NotifyTraveler, None)


class VisaApplicationFlow(Flow[Application]):
    def __init__(self, services: Services, poll_interval: timedelta):
        self.submit = SubmitApplication(services)
        self.submission_failure = RecordSubmissionFailure()
        self.poll = PollSecurityCheck(services, poll_interval)
        self.resume_polling = ResumePolling()
        self.check_deadline = CheckDeadline()
        self.notify_staff = NotifyStaff(services)
        self.retry_staff_notice = RetryStaffNotice()
        self.await_pickup = AwaitPickup()
        self.withdraw_case = WithdrawCase(services)
        self.retry_withdrawal = RetryWithdrawal()
        self.notify_traveler = NotifyTraveler(services)
        self.retry_traveler_notice = RetryTravelerNotice()

    def get_steps(self) -> StepList[Application]:
        return StepList.start_step(self.submit).other_steps(
            self.submission_failure, self.poll, self.resume_polling, self.check_deadline,
            self.notify_staff, self.retry_staff_notice, self.await_pickup, self.withdraw_case,
            self.retry_withdrawal, self.notify_traveler, self.retry_traveler_notice,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(APPLICATION, STATE, REVISION, PICKUP)

    @rpc(lock_attributes=(STATE_LOCK,))
    def choose_pickup(self, context: Context, input: str) -> RPCResult[PickupReply]:
        slot = input.strip()
        state = STATE.get(context)
        if not slot:
            return RPCResult(PickupReply(False, "Choose a non-empty pickup slot."))
        if state.pickup_slot == slot:
            return RPCResult(PickupReply(True, "Pickup slot recorded."))
        if state.status != "awaiting pickup slot" or past_application_cutoff(context):
            return RPCResult(PickupReply(False, "Pickup selection is closed or has not opened."))
        update_state(context, pickup_slot=slot, status="completed")
        PICKUP.publish(context, slot)
        return RPCResult(PickupReply(True, "Pickup slot recorded."))

    def handle_timeout(self, context: Context) -> StepDecision:
        state = STATE.get(context)
        if state.status in {"completed", "refused"}:
            return force_complete(state.status)
        update_state(context, status="expired")
        return go_to(WithdrawCase, None).with_canceling_steps(
            SubmitApplication, RecordSubmissionFailure, PollSecurityCheck, ResumePolling,
            CheckDeadline, AwaitPickup, NotifyStaff, RetryStaffNotice,
        )
