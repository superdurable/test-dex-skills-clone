"""Visa application Flow: submit, security check, pickup slot, 14-day expiry."""
import asyncio
from dataclasses import dataclass, field
from datetime import timedelta

from dex import (
    AsyncContext, Attribute, FlowTimeoutPolicy, IdReusePolicy, StartFlowOptions, Channel, Context, Flow, FlowTimeoutHandlerOptions,
    PersistenceSchema, RetryPolicy, RPCResult, Step, StepDecision, StepList,
    StepMovement, StepOptions, Stream, Timer, Wait, dead_end, force_complete,
    go_to, go_to_many, graceful_complete, rpc,
)

from services import ConsulatePortal, Notifier, PortalSubmission

FLOW_DEADLINE = timedelta(days=14)
CHECK_DEADLINE = timedelta(days=3)
POLL_INTERVAL = timedelta(seconds=60)
LOOKUP_TIMEOUT = timedelta(seconds=10)

# Overall application statuses.
SUBMITTING = "submitting"
SUBMISSION_FAILED = "submission failed"
CHECK_IN_PROGRESS = "security check in progress"
CHECK_OVERDUE = "check overdue"
REFUSED = "refused"
AWAITING_PICKUP_SLOT = "awaiting pickup slot"
PICKUP_SCHEDULED = "pickup scheduled"
EXPIRED = "expired"

# Consulate check statuses.
APPROVED = "approved"
CHECK_FINAL = (APPROVED, "refused")


@dataclass(frozen=True)
class Traveler:
    name: str
    passport_number: str
    email: str


@dataclass(frozen=True)
class Document:
    kind: str
    reference: str


@dataclass(frozen=True)
class ApplicationRequest:
    application_number: str
    traveler: Traveler
    documents: list[Document] = field(default_factory=list)


@dataclass(frozen=True)
class SlotRequest:
    slot: str


APPLICATION = Attribute("application", ApplicationRequest)
STATUS = Attribute("application-status", str)
CASE_NUMBER = Attribute("case-number", str)
CHECK_STATUS = Attribute("check-status", str)
PICKUP_SLOT = Attribute("pickup-slot", str)
PICKUP_REQUESTED = Attribute("pickup-requested", bool)
PICKUP_SLOTS = Channel("pickup-slots", str)
# Best-effort live feed of check status changes; the Attribute is the record.
CHECK_STATUS_CHANGES = Stream("check-status-changes", str, 1 << 20)


# dex:group group-id:recovery group-label:"Recovery"
# dex:explanation text:"Record that the portal refused the submission and notify staff."
class RecordSubmissionFailed(Step[ApplicationRequest]):
    def __init__(self, notifier: Notifier) -> None:
        self.notifier = notifier

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: ApplicationRequest
    ) -> StepDecision:
        STATUS.set(context, SUBMISSION_FAILED)
        await self.notifier.notify_staff(
            f"{input.application_number}-submission-failed",
            input.application_number,
            "Consulate portal refused the submission after 5 tries.",
        )
        return graceful_complete(SUBMISSION_FAILED)


# dex:group group-id:submission group-label:"Submission"
# dex:explanation text:"Submit the application to the consulate portal and keep the case number."
class SubmitApplication(Step[ApplicationRequest]):
    def __init__(self, portal: ConsulatePortal) -> None:
        self.portal = portal

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=2),
            execute_retry=RetryPolicy(
                maximum_attempts=5, total_duration=timedelta(hours=1)
            ),
        ).on_execute_failure_proceed_to(RecordSubmissionFailed)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: ApplicationRequest
    ) -> StepDecision:
        submission = PortalSubmission(
            input.application_number,
            input.traveler.name,
            input.traveler.passport_number,
            [d.reference for d in input.documents],
        )
        # The application number is the portal reference: repeats are one submission.
        case_number = await asyncio.wait_for(
            self.portal.submit_application(input.application_number, submission),
            timeout=60,
        )
        CASE_NUMBER.set(context, case_number)
        STATUS.set(context, CHECK_IN_PROGRESS)
        return go_to_many(
            StepMovement.of(PollSecurityCheck, ""),
            StepMovement.of(WatchCheckDeadline, None),
        )


# dex:group group-id:recovery group-label:"Recovery"
# dex:explanation text:"Alert staff that status lookups keep failing; the deadline watcher still applies."
class RecordCheckLookupFailed(Step[str]):
    def __init__(self, notifier: Notifier) -> None:
        self.notifier = notifier

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: str
    ) -> StepDecision:
        application = APPLICATION.get(context)
        assert application is not None
        await self.notifier.notify_staff(
            f"{application.application_number}-lookup-failed",
            application.application_number,
            "Security check status lookups keep failing.",
        )
        return dead_end()


# dex:group group-id:check group-label:"Security check"
# dex:explanation text:"Poll the consulate until the check status changes, record it, and publish the change."
class PollSecurityCheck(Step[str]):
    """Input is the last recorded check status ("" before the first one).

    Each execution returns at the next status change, so every change is
    committed to an Attribute and published to the Stream.
    """

    def __init__(self, portal: ConsulatePortal, notifier: Notifier) -> None:
        self.portal = portal
        self.notifier = notifier

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=CHECK_DEADLINE + timedelta(hours=1),
            heartbeat_timeout=timedelta(minutes=5),
            execute_retry=RetryPolicy(
                maximum_attempts=3, total_duration=CHECK_DEADLINE + timedelta(hours=2)
            ),
        ).on_execute_failure_proceed_to(RecordCheckLookupFailed)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: str
    ) -> StepDecision:
        case_number = CASE_NUMBER.get(context)
        assert case_number is not None
        while True:
            if context.is_cancellation_requested():
                return dead_end()
            status = await asyncio.wait_for(
                self.portal.lookup_check_status(case_number),
                LOOKUP_TIMEOUT.total_seconds(),
            )
            if status != input:
                break
            await context.heartbeat(status)
            await asyncio.sleep(POLL_INTERVAL.total_seconds())

        CHECK_STATUS.set(context, status)
        CHECK_STATUS_CHANGES.write(context, status)
        if status == APPROVED:
            STATUS.set(context, AWAITING_PICKUP_SLOT)
            return go_to(AwaitPickupSlot, case_number).with_canceling_steps(
                WatchCheckDeadline
            )
        if status == "refused":
            STATUS.set(context, REFUSED)
            return graceful_complete(REFUSED).with_canceling_steps(WatchCheckDeadline)
        return go_to(PollSecurityCheck, status)


# dex:group group-id:check group-label:"Security check"
# dex:explanation text:"Close the application as check overdue if the check is unfinished after 3 days."
class WatchCheckDeadline(Step[None]):
    def __init__(self, notifier: Notifier) -> None:
        self.notifier = notifier

    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(Timer.by_duration(CHECK_DEADLINE))

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: None
    ) -> StepDecision:
        if CHECK_STATUS.get(context) in CHECK_FINAL:
            return dead_end()
        application = APPLICATION.get(context)
        assert application is not None
        STATUS.set(context, CHECK_OVERDUE)
        await self.notifier.notify_staff(
            f"{application.application_number}-check-overdue",
            application.application_number,
            "Security check not finished within 3 days.",
        )
        return graceful_complete(CHECK_OVERDUE).with_canceling_steps(PollSecurityCheck)


# dex:group group-id:pickup group-label:"Passport pickup"
# dex:explanation text:"Wait for the traveler to choose a passport pickup slot and record it."
class AwaitPickupSlot(Step[str]):
    def wait_for(self, context: Context, input: str) -> Wait:
        return Wait.until(PICKUP_SLOTS.for_one())

    def execute(self, context: Context, input: str) -> StepDecision:
        slot = PICKUP_SLOTS.results(context)[0]
        PICKUP_SLOT.set(context, slot)
        STATUS.set(context, PICKUP_SCHEDULED)
        return graceful_complete(PICKUP_SCHEDULED)


# dex:group group-id:recovery group-label:"Recovery"
# dex:explanation text:"Record expiry and alert staff when the case withdrawal could not be completed."
class RecordExpiryWithoutWithdrawal(Step[None]):
    def __init__(self, notifier: Notifier) -> None:
        self.notifier = notifier

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: None
    ) -> StepDecision:
        application = APPLICATION.get(context)
        assert application is not None
        STATUS.set(context, EXPIRED)
        await self.notifier.notify_staff(
            f"{application.application_number}-withdraw-failed",
            application.application_number,
            "Application expired but the consulate case could not be withdrawn.",
        )
        return force_complete(EXPIRED)


class VisaApplicationFlow(Flow[ApplicationRequest]):
    def __init__(self, portal: ConsulatePortal, notifier: Notifier) -> None:
        self.notifier = notifier
        self.portal = portal
        self.submit_application = SubmitApplication(portal)
        self.record_submission_failed = RecordSubmissionFailed(notifier)
        self.poll_security_check = PollSecurityCheck(portal, notifier)
        self.record_check_lookup_failed = RecordCheckLookupFailed(notifier)
        self.watch_check_deadline = WatchCheckDeadline(notifier)
        self.await_pickup_slot = AwaitPickupSlot()
        self.record_expiry_without_withdrawal = RecordExpiryWithoutWithdrawal(notifier)

    def get_steps(self) -> StepList[ApplicationRequest]:
        return StepList.start_step(self.submit_application).other_steps(
            self.record_submission_failed,
            self.poll_security_check,
            self.record_check_lookup_failed,
            self.watch_check_deadline,
            self.await_pickup_slot,
            self.record_expiry_without_withdrawal,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            APPLICATION, STATUS, CASE_NUMBER, CHECK_STATUS, PICKUP_SLOT,
            PICKUP_REQUESTED, PICKUP_SLOTS, CHECK_STATUS_CHANGES,
        )

    async def handle_timeout(self, context: AsyncContext) -> StepDecision:  # type: ignore[override]
        """14 days after the start: withdraw the case, tell the traveler, close."""
        application = APPLICATION.get(context)
        assert application is not None
        case_number = CASE_NUMBER.get(context)
        if case_number:
            await self.portal.withdraw_case(
                f"{application.application_number}-withdraw", case_number
            )
        await self.notifier.notify_traveler(
            f"{application.application_number}-expired",
            application.traveler.email,
            "Your visa application expired after 14 days and was withdrawn.",
        )
        STATUS.set(context, EXPIRED)
        return force_complete(EXPIRED)

    @rpc(timeout=timedelta(seconds=10), lock_attributes=(PICKUP_REQUESTED.lock(),))
    def choose_pickup_slot(self, context: Context, request: SlotRequest) -> RPCResult[bool]:
        """Traveler action. Accepts one slot, and only after approval."""
        if (
            CHECK_STATUS.get(context) != APPROVED
            or PICKUP_REQUESTED.get(context)
            or not request.slot.strip()
        ):
            return RPCResult(False)
        PICKUP_REQUESTED.set(context, True)
        PICKUP_SLOTS.publish(context, request.slot)
        return RPCResult(True)

    @rpc(timeout=timedelta(seconds=10))
    def get_application_state(self, context: Context) -> RPCResult[str]:
        return RPCResult(STATUS.get(context) or SUBMITTING)


def start_options(request: ApplicationRequest) -> StartFlowOptions:
    """Start options: stable request identity, 14-day legal deadline, initial facts."""
    return StartFlowOptions(
        request_id=f"visa-{request.application_number}",
        ignore_already_started=True,
        id_reuse_policy=IdReusePolicy.DISALLOW,
        timeout=FLOW_DEADLINE,
        timeout_policy=FlowTimeoutPolicy.HANDLER,
        timeout_handler_options=FlowTimeoutHandlerOptions(
            method_timeout=timedelta(minutes=5),
            retry=RetryPolicy(maximum_attempts=5, total_duration=timedelta(hours=2)),
        ).on_failure_proceed_to(RecordExpiryWithoutWithdrawal),
    ).with_attribute(APPLICATION, request)
