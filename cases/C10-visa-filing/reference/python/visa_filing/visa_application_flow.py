"""VisaApplicationFlow: submit to the consulate, poll the security check, then take a pickup slot."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from datetime import timedelta
from typing import TypeVar

from dex import (
    AsyncContext,
    Attribute,
    Channel,
    Context,
    Flow,
    PersistenceSchema,
    RetryPolicy,
    Step,
    StepDecision,
    StepList,
    StepMovement,
    StepOptions,
    Stream,
    Timer,
    Wait,
    dead_end,
    force_fail,
    go_to,
    go_to_many,
    graceful_complete,
    rpc,
)

from visa_filing.consulate_portal import (
    ConsulatePortal,
    NotificationService,
    SecurityCheckStatus,
)

ValueT = TypeVar("ValueT")

# The legal limit for one application; the controller starts the Flow with it.
APPLICATION_DEADLINE = timedelta(days=14)

# Keep STATUS_POLL_INTERVAL + PORTAL_CALL_TIMEOUT <= CHECK_HEARTBEAT_TIMEOUT - 10s.
# The deadline watchdog's Timer enforces MAX_SECURITY_CHECK_WAIT from submission.
STATUS_POLL_INTERVAL = timedelta(seconds=30)
PORTAL_CALL_TIMEOUT = timedelta(seconds=10)
CHECK_HEARTBEAT_TIMEOUT = timedelta(minutes=1)
MAX_SECURITY_CHECK_WAIT = timedelta(days=3)
LOOKUP_RETRY_MAX_INTERVAL = timedelta(minutes=10)

SUBMISSION_FAILED = "submission failed"
IN_SECURITY_CHECK = "in security check"
CHECK_OVERDUE = "check overdue"
REFUSED = "refused"
AWAITING_PICKUP_SLOT = "awaiting pickup slot"
PICKUP_SLOT_CHOSEN = "pickup slot chosen"
COMPLETED = "completed"
EXPIRED = "expired"


@dataclass(frozen=True)
class VisaApplication:
    application_number: str
    traveler: str
    documents: list[str]


@dataclass(frozen=True)
class PickupSlotChoice:
    slot_id: str


@dataclass(frozen=True)
class CheckStatusChange:
    case_number: str
    status: SecurityCheckStatus


@dataclass(frozen=True)
class CheckProgress:
    """Input of one polling call: the case and the check status already committed, if any."""

    case_number: str
    committed_status: SecurityCheckStatus | None = None


VISA_APPLICATION = Attribute("visa-application", VisaApplication)
APPLICATION_STATUS = Attribute("application-status", str)
CASE_NUMBER = Attribute("case-number", str)
CHECK_STATUS = Attribute("check-status", str)
PICKUP_SLOT = Attribute("pickup-slot", str)

PICKUP_SLOT_CHOSEN_CHANNEL = Channel("PickupSlotChosen", PickupSlotChoice)
# Published once the check is approved or refused, so the deadline watchdog stops waiting.
SECURITY_CHECK_FINISHED = Channel("SecurityCheckFinished", type(None))

# Written only when the observed check status changes; check-status is the durable record.
CHECK_STATUS_CHANGES = Stream("CheckStatusChanges", CheckStatusChange, 1 << 20)


class ApplicationNotAwaitingPickupSlotError(ValueError):
    """Raised when a pickup slot is chosen while the application is not waiting for one."""


def read_optional_attribute(context: Context, attribute: Attribute[ValueT]) -> ValueT | None:
    """Returns the Attribute value, or None when it has not been written yet.

    SDK 1.45.17 returns None for a missing value; its docstring says KeyError, so both are handled.
    """
    try:
        return attribute.get(context)
    except KeyError:
        return None


# dex:group group-id:submission group-label:"Submission"
# dex:explanation text:"Record that the portal refused all 5 submissions and notify staff."
class RecordSubmissionFailed(Step[VisaApplication]):
    def __init__(self, notifications: NotificationService) -> None:
        self.notifications = notifications

    def execute(self, context: Context, input: VisaApplication) -> StepDecision:
        failure = context.recovery_error
        detail = failure.detail if failure is not None else "unknown error"
        APPLICATION_STATUS.set(context, SUBMISSION_FAILED)
        self.notifications.notify_staff(
            input.application_number,
            f"application {input.application_number} could not be submitted: {detail}",
        )
        return force_fail(f"submission of application {input.application_number} failed")


# dex:group group-id:security-check group-label:"Security check"
# dex:explanation text:"Record the check as overdue and notify staff if it has not finished 3 days after submission."
class WatchSecurityCheckDeadline(Step[str]):
    def __init__(self, notifications: NotificationService) -> None:
        self.notifications = notifications

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(APPLICATION_STATUS.lock(),))

    def wait_for(self, context: Context, input: str) -> Wait:
        return Wait.any_of(
            Timer.by_duration(MAX_SECURITY_CHECK_WAIT), SECURITY_CHECK_FINISHED.for_one()
        )

    def execute(self, context: Context, input: str) -> StepDecision:
        # A Timer that ties with a finished check finds the status already changed.
        if (
            not context.has_timer_fired()
            or read_optional_attribute(context, APPLICATION_STATUS) != IN_SECURITY_CHECK
        ):
            return dead_end()
        APPLICATION_STATUS.set(context, CHECK_OVERDUE)
        self.notifications.notify_staff(
            VISA_APPLICATION.get(context).application_number,
            f"the security check of case {input} did not finish within 3 days",
        )
        return force_fail(f"security check of case {input} is overdue")


# dex:group group-id:pickup group-label:"Passport pickup"
# dex:explanation text:"Wait for the traveler's pickup slot and complete the application."
class AwaitPickupSlot(Step[str]):
    def wait_for(self, context: Context, input: str) -> Wait:
        return Wait.until(PICKUP_SLOT_CHOSEN_CHANNEL.for_one())

    def execute(self, context: Context, input: str) -> StepDecision:
        choice = PICKUP_SLOT_CHOSEN_CHANNEL.results(context)[0]
        PICKUP_SLOT.set(context, choice.slot_id)
        APPLICATION_STATUS.set(context, COMPLETED)
        return graceful_complete(COMPLETED)


# dex:group group-id:security-check group-label:"Security check"
# dex:explanation text:"Look up the security check status until it differs from the committed status."
class AwaitSecurityCheck(Step[CheckProgress]):
    def __init__(self, portal: ConsulatePortal) -> None:
        self.portal = portal

    def get_step_options(self) -> StepOptions:
        # Transient lookup errors retry until the watchdog's 3-day Timer decides; no lock is held.
        return StepOptions(
            execute_method_timeout=MAX_SECURITY_CHECK_WAIT,
            heartbeat_timeout=CHECK_HEARTBEAT_TIMEOUT,
            execute_retry=RetryPolicy(
                initial_interval=timedelta(seconds=10),
                backoff_coefficient=2.0,
                maximum_interval=LOOKUP_RETRY_MAX_INTERVAL,
                maximum_attempts=0,
                total_duration=MAX_SECURITY_CHECK_WAIT,
            ),
        )

    async def execute(self, context: AsyncContext, input: CheckProgress) -> StepDecision:
        # The checkpoint is the last streamed status. Resuming from the stored status can reduce repeated Stream messages after a retry.
        streamed_status = context.get_last_heartbeat_value(SecurityCheckStatus)
        if streamed_status is None:
            streamed_status = input.committed_status
        while True:
            status = await asyncio.wait_for(
                self.portal.lookup_check_status(input.case_number),
                PORTAL_CALL_TIMEOUT.total_seconds(),
            )
            if status != input.committed_status:
                if status != streamed_status:
                    CHECK_STATUS_CHANGES.write(context, CheckStatusChange(input.case_number, status))
                    await context.heartbeat(status)
                return go_to(RecordCheckStatus, CheckStatusChange(input.case_number, status))
            await context.heartbeat(streamed_status)
            await asyncio.sleep(STATUS_POLL_INTERVAL.total_seconds())


# dex:group group-id:security-check group-label:"Security check"
# dex:explanation text:"Commit the changed check status, then finish the check or keep polling."
class RecordCheckStatus(Step[CheckStatusChange]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(APPLICATION_STATUS.lock(),))

    def execute(self, context: Context, input: CheckStatusChange) -> StepDecision:
        if read_optional_attribute(context, APPLICATION_STATUS) != IN_SECURITY_CHECK:
            # The watchdog already recorded the check as overdue.
            return dead_end()
        CHECK_STATUS.set(context, input.status.value)
        if input.status is SecurityCheckStatus.APPROVED:
            APPLICATION_STATUS.set(context, AWAITING_PICKUP_SLOT)
            SECURITY_CHECK_FINISHED.publish(context, None)
            return go_to(AwaitPickupSlot, input.case_number)
        if input.status is SecurityCheckStatus.REFUSED:
            APPLICATION_STATUS.set(context, REFUSED)
            SECURITY_CHECK_FINISHED.publish(context, None)
            return graceful_complete(REFUSED)
        return go_to(AwaitSecurityCheck, CheckProgress(input.case_number, input.status))


# dex:group group-id:submission group-label:"Submission"
# dex:explanation text:"Submit the application to the consulate portal and store the case number."
class SubmitToConsulate(Step[VisaApplication]):
    def __init__(self, portal: ConsulatePortal) -> None:
        self.portal = portal

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_retry=RetryPolicy(
                initial_interval=timedelta(seconds=5),
                backoff_coefficient=2.0,
                maximum_attempts=5,
            ),
        ).on_execute_failure_proceed_to(RecordSubmissionFailed)

    async def execute(self, context: AsyncContext, input: VisaApplication) -> StepDecision:
        case_number = await asyncio.wait_for(
            self.portal.submit_application(
                f"{context.flow_id}-submit",
                input.application_number,
                input.traveler,
                list(input.documents),
            ),
            PORTAL_CALL_TIMEOUT.total_seconds(),
        )
        CASE_NUMBER.set(context, case_number)
        APPLICATION_STATUS.set(context, IN_SECURITY_CHECK)
        # The watchdog holds the 3-day bound, so polling may return after every change.
        return go_to_many(
            StepMovement.of(AwaitSecurityCheck, CheckProgress(case_number)),
            StepMovement.of(WatchSecurityCheckDeadline, case_number),
        )


class VisaApplicationFlow(Flow[VisaApplication]):
    def __init__(
        self, portal: ConsulatePortal, notifications: NotificationService
    ) -> None:
        self.portal = portal
        self.notifications = notifications
        self.submit_to_consulate = SubmitToConsulate(portal)
        self.record_submission_failed = RecordSubmissionFailed(notifications)
        self.await_security_check = AwaitSecurityCheck(portal)
        self.record_check_status = RecordCheckStatus()
        self.watch_security_check_deadline = WatchSecurityCheckDeadline(notifications)
        self.await_pickup_slot = AwaitPickupSlot()

    def get_steps(self) -> StepList[VisaApplication]:
        return StepList.start_step(self.submit_to_consulate).other_steps(
            self.record_submission_failed,
            self.await_security_check,
            self.record_check_status,
            self.watch_security_check_deadline,
            self.await_pickup_slot,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            VISA_APPLICATION,
            APPLICATION_STATUS,
            CASE_NUMBER,
            CHECK_STATUS,
            PICKUP_SLOT,
            PICKUP_SLOT_CHOSEN_CHANNEL,
            SECURITY_CHECK_FINISHED,
            CHECK_STATUS_CHANGES,
        )

    @rpc(lock_attributes=(APPLICATION_STATUS.lock(),))
    def choose_pickup_slot(self, context: Context, input: PickupSlotChoice) -> None:
        status = read_optional_attribute(context, APPLICATION_STATUS)
        if status != AWAITING_PICKUP_SLOT:
            raise ApplicationNotAwaitingPickupSlotError(
                f"the application is not waiting for a pickup slot (status: {status})"
            )
        APPLICATION_STATUS.set(context, PICKUP_SLOT_CHOSEN)
        PICKUP_SLOT_CHOSEN_CHANNEL.publish(context, PickupSlotChoice(input.slot_id.strip()))

    async def handle_timeout(self, context: AsyncContext) -> StepDecision:
        """The 14-day legal deadline: close as expired, withdraw any consulate case, tell the traveler."""
        case_number = read_optional_attribute(context, CASE_NUMBER)
        if case_number is not None:
            await asyncio.wait_for(
                self.portal.withdraw_case(case_number),
                PORTAL_CALL_TIMEOUT.total_seconds(),
            )
        # The controller writes visa-application when it starts the Flow.
        application = VISA_APPLICATION.get(context)
        self.notifications.notify_traveler(
            application.application_number,
            application.traveler,
            f"application {application.application_number} expired after 14 days and was closed",
        )
        APPLICATION_STATUS.set(context, EXPIRED)
        return force_fail("the application was not finished within 14 days")


APPLICATION_NOT_AWAITING_PICKUP_SLOT_ERROR_TYPE = (
    f"{ApplicationNotAwaitingPickupSlotError.__module__}."
    f"{ApplicationNotAwaitingPickupSlotError.__qualname__}"
)
