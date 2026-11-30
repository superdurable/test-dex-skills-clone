"""Visa application process.

One Flow per application. Lifecycle:

  SubmitApplication -> (parallel) AwaitSecurityCheck <-> RecordCheckStatus
                                  SecurityCheckDeadline (3-day Timer)
  approved -> AwaitPickupSlot -> done
  refused / check overdue / submission failed -> done
  14 days after start -> Flow timeout handler: expired
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from datetime import timedelta
from typing import Any

from dex import (
    Action,
    AsyncContext,
    Attribute,
    AttributeMatch,
    Channel,
    Context,
    Flow,
    FlowTimeoutHandlerOptions,
    FlowTimeoutPolicy,
    IdReusePolicy,
    PersistenceSchema,
    RetryPolicy,
    RPCResult,
    StartFlowOptions,
    Step,
    StepDecision,
    StepList,
    StepMovement,
    StepOptions,
    Stream,
    Timer,
    Wait,
    dead_end,
    force_complete,
    go_to,
    go_to_many,
    rpc,
    when_attribute_matches,
)

from visa_app.services import ConsulatePortal, Notifier, PortalError

# ---- Business constants (never shortened for tests; tests skip Timers instead) ----

APPLICATION_DEADLINE = timedelta(days=14)
SECURITY_CHECK_LIMIT = timedelta(days=3)
SUBMISSION_ATTEMPTS = 5
PORTAL_CALL_TIMEOUT = timedelta(seconds=10)

# ---- Application statuses ----

SUBMITTING = "submitting"
SUBMISSION_FAILED = "submission failed"
SECURITY_CHECK = "security check"
AWAITING_PICKUP_SLOT = "awaiting pickup slot"
PICKUP_SCHEDULED = "pickup scheduled"
REFUSED = "refused"
CHECK_OVERDUE = "check overdue"
EXPIRED = "expired"

# ---- Types ----


@dataclass(frozen=True)
class ApplicationRequest:
    application_number: str
    traveler: str
    documents: list[str]


@dataclass(frozen=True)
class CheckProgress:
    last_status: str


@dataclass(frozen=True)
class CheckObservation:
    status: str


@dataclass(frozen=True)
class CheckStatusEvent:
    """One change of the consulate check status, as shown to a watching traveler."""

    revision: int
    status: str


@dataclass(frozen=True)
class PickupSlotChoice:
    slot: str


# ---- State ----

APPLICATION_NUMBER = Attribute("application-number", str)
TRAVELER = Attribute("traveler", str)
DOCUMENTS = Attribute("documents", list[str])
CASE_NUMBER = Attribute("case-number", str)
APPLICATION_STATUS = Attribute("application-status", str)
CHECK_STATUS = Attribute("check-status", str)
CHECK_REVISION = Attribute("check-revision", int)
PICKUP_SLOT = Attribute("pickup-slot", str)
PICKUP_CHOICES = Channel("pickup-choices", str)
CHECK_STATUS_CHANGES = Stream("check-status-changes", CheckStatusEvent, 1 << 20)


def flow_id_for(application_number: str) -> str:
    return f"visa-application-{application_number}"


def portal_reference(application_number: str) -> str:
    """The reference we choose; the portal treats repeats as one submission."""
    return f"visa-{application_number}"


def start_options(request: ApplicationRequest) -> StartFlowOptions:
    """Start identity, 14-day limit, and the state known at start."""
    return (
        StartFlowOptions(
            request_id=f"start-{request.application_number}",
            ignore_already_started=True,
            id_reuse_policy=IdReusePolicy.DISALLOW,
            timeout=APPLICATION_DEADLINE,
            timeout_policy=FlowTimeoutPolicy.HANDLER,
            timeout_handler_options=FlowTimeoutHandlerOptions(
                method_timeout=timedelta(minutes=2),
                retry=RetryPolicy(maximum_attempts=5),
            ),
        )
        .with_attribute(APPLICATION_NUMBER, request.application_number)
        .with_attribute(TRAVELER, request.traveler)
        .with_attribute(DOCUMENTS, request.documents)
        .with_attribute(APPLICATION_STATUS, SUBMITTING)
        .with_attribute(CHECK_STATUS, "not started")
        .with_attribute(CHECK_REVISION, 0)
    )


# ---- Steps ----


# dex:group group-id:submission group-label:"Submission"
# dex:explanation text:"Record that the portal could not take the submission after all tries and notify staff."
class RecordSubmissionFailed(Step[ApplicationRequest]):
    def __init__(self, notifier: Notifier) -> None:
        self.notifier = notifier

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: ApplicationRequest
    ) -> StepDecision:
        await self.notifier.notify_staff(
            f"{portal_reference(input.application_number)}:submission-failed",
            input.application_number,
            "The consulate portal refused the submission after 5 tries.",
        )
        APPLICATION_STATUS.set(context, SUBMISSION_FAILED)
        return force_complete(SUBMISSION_FAILED)


# dex:group group-id:submission group-label:"Submission"
# dex:explanation text:"Submit the application to the consulate portal and start the security check."
class SubmitApplication(Step[ApplicationRequest]):
    def __init__(self, portal: ConsulatePortal) -> None:
        self.portal = portal

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=30),
            execute_retry=RetryPolicy(maximum_attempts=SUBMISSION_ATTEMPTS),
        ).on_execute_failure_proceed_to(RecordSubmissionFailed)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: ApplicationRequest
    ) -> StepDecision:
        case_number = await asyncio.wait_for(
            self.portal.submit_application(
                portal_reference(input.application_number), input.traveler, input.documents
            ),
            PORTAL_CALL_TIMEOUT.total_seconds(),
        )
        CASE_NUMBER.set(context, case_number)
        APPLICATION_STATUS.set(context, SECURITY_CHECK)
        return go_to_many(
            StepMovement.of(AwaitSecurityCheck, CheckProgress("")),
            StepMovement.of(SecurityCheckDeadline, None),
        )


# dex:group group-id:check group-label:"Security check"
# dex:explanation text:"Look the check status up at the portal until it differs from the last recorded status."
class AwaitSecurityCheck(Step[CheckProgress]):
    def __init__(self, portal: ConsulatePortal, poll_interval: timedelta = timedelta(seconds=30)) -> None:
        # The loop must heartbeat inside the one-minute heartbeat timeout.
        if poll_interval + PORTAL_CALL_TIMEOUT > timedelta(seconds=50):
            raise ValueError("poll interval plus call timeout must stay within 50 seconds")
        self.portal = portal
        self.poll_interval = poll_interval

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=SECURITY_CHECK_LIMIT,
            execute_retry=RetryPolicy(maximum_attempts=3, total_duration=SECURITY_CHECK_LIMIT),
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: CheckProgress
    ) -> StepDecision:
        case_number = CASE_NUMBER.get(context) or ""
        while True:
            if context.is_cancellation_requested():
                return dead_end()
            try:
                status = await asyncio.wait_for(
                    self.portal.lookup_status(case_number),
                    PORTAL_CALL_TIMEOUT.total_seconds(),
                )
            except (PortalError, TimeoutError):
                # Not answered yet is a normal poll outcome; the 3-day Timer bounds the wait.
                status = input.last_status
            if status != input.last_status:
                return go_to(RecordCheckStatus, CheckObservation(status))
            await context.heartbeat(input.last_status)
            await asyncio.sleep(self.poll_interval.total_seconds())


# dex:group group-id:check group-label:"Security check"
# dex:explanation text:"Commit the new check status, show it to watchers, and route on approval or refusal."
class RecordCheckStatus(Step[CheckObservation]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_lock_attributes=(
                APPLICATION_STATUS.lock(),
                CHECK_STATUS.lock(),
                CHECK_REVISION.lock(),
            ),
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: CheckObservation
    ) -> StepDecision:
        if APPLICATION_STATUS.get(context) != SECURITY_CHECK:
            return dead_end()  # the check was already closed out, for example as overdue
        revision = (CHECK_REVISION.get(context) or 0) + 1
        CHECK_STATUS.set(context, input.status)
        CHECK_REVISION.set(context, revision)
        CHECK_STATUS_CHANGES.write(context, CheckStatusEvent(revision, input.status))
        if input.status == "approved":
            APPLICATION_STATUS.set(context, AWAITING_PICKUP_SLOT)
            return go_to(AwaitPickupSlot, None).with_canceling_steps(SecurityCheckDeadline)
        if input.status == "refused":
            APPLICATION_STATUS.set(context, REFUSED)
            return force_complete(REFUSED)
        return go_to(AwaitSecurityCheck, CheckProgress(input.status))


# dex:group group-id:check group-label:"Security check"
# dex:explanation text:"Close the application as check overdue and notify staff if the check is still open after 3 days."
class SecurityCheckDeadline(Step[None]):
    def __init__(self, notifier: Notifier) -> None:
        self.notifier = notifier

    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(Timer.by_duration(SECURITY_CHECK_LIMIT))

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(APPLICATION_STATUS.lock(),))

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: None
    ) -> StepDecision:
        if APPLICATION_STATUS.get(context) != SECURITY_CHECK:
            return dead_end()  # the check finished first
        number = APPLICATION_NUMBER.get(context) or ""
        await self.notifier.notify_staff(
            f"{portal_reference(number)}:check-overdue",
            number,
            "The security check did not finish within 3 days.",
        )
        APPLICATION_STATUS.set(context, CHECK_OVERDUE)
        return force_complete(CHECK_OVERDUE)


# dex:group group-id:pickup group-label:"Passport pickup"
# dex:explanation text:"Wait for the traveler to choose a passport pickup slot, then finish the application."
class AwaitPickupSlot(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(PICKUP_CHOICES.for_one())

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: None
    ) -> StepDecision:
        slot = PICKUP_CHOICES.results(context)[0]
        APPLICATION_STATUS.set(context, PICKUP_SCHEDULED)
        return force_complete(slot)


# ---- Flow ----


class VisaApplicationFlow(Flow[ApplicationRequest]):
    def __init__(
        self,
        portal: ConsulatePortal,
        notifier: Notifier,
        poll_interval: timedelta = timedelta(seconds=30),
    ) -> None:
        self.portal = portal
        self.notifier = notifier
        self.submit_application = SubmitApplication(portal)
        self.record_submission_failed = RecordSubmissionFailed(notifier)
        self.await_security_check = AwaitSecurityCheck(portal, poll_interval)
        self.record_check_status = RecordCheckStatus()
        self.security_check_deadline = SecurityCheckDeadline(notifier)
        self.await_pickup_slot = AwaitPickupSlot()

    def get_steps(self) -> StepList[ApplicationRequest]:
        return StepList.start_step(self.submit_application).other_steps(
            self.record_submission_failed,
            self.await_security_check,
            self.record_check_status,
            self.security_check_deadline,
            self.await_pickup_slot,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            APPLICATION_NUMBER,
            TRAVELER,
            DOCUMENTS,
            CASE_NUMBER,
            APPLICATION_STATUS,
            CHECK_STATUS,
            CHECK_REVISION,
            PICKUP_SLOT,
            PICKUP_CHOICES,
            CHECK_STATUS_CHANGES,
        )

    async def handle_timeout(self, context: AsyncContext) -> StepDecision:  # type: ignore[override]
        """14 days after the start: expire, withdraw the consulate case, notify the traveler."""
        number = APPLICATION_NUMBER.get(context) or ""
        reference = portal_reference(number)
        # Withdraw by our own reference: it is known even if a submission outcome was lost.
        await self.portal.withdraw_case(reference)
        await self.notifier.notify_traveler(
            f"{reference}:expired",
            number,
            "Your visa application expired after 14 days and the consulate case was withdrawn.",
        )
        APPLICATION_STATUS.set(context, EXPIRED)
        return force_complete(EXPIRED)

    # dex:input field-name:slot value-type:string source:user required:true description:"Passport pickup slot"
    @rpc(
        lock_attributes=(PICKUP_SLOT.lock(),),
        action=Action(
            "Choose pickup slot",
            required_permission="visa.pickup.choose",
            condition=when_attribute_matches(
                APPLICATION_STATUS, AttributeMatch.equal_to(AWAITING_PICKUP_SLOT)
            ),
        ),
    )
    def choose_pickup_slot(self, context: Context, choice: PickupSlotChoice) -> RPCResult[str]:
        if APPLICATION_STATUS.get(context) != AWAITING_PICKUP_SLOT:
            return RPCResult("not approved yet")
        if not choice.slot.strip():
            return RPCResult("slot required")
        if PICKUP_SLOT.get(context):
            return RPCResult("slot already chosen")
        PICKUP_SLOT.set(context, choice.slot)
        PICKUP_CHOICES.publish(context, choice.slot)
        return RPCResult("accepted")

    # dex:field attribute-key:application-status value-type:string editable:false description:"Application status" ui-slot:status
    # dex:field attribute-key:check-status value-type:string editable:false description:"Consulate check status"
    @rpc(name="GetDexSummary")
    def get_dex_summary(self, context: Context) -> RPCResult[dict[str, Any]]:
        return RPCResult(
            {
                "application-status": APPLICATION_STATUS.get(context),
                "check-status": CHECK_STATUS.get(context),
            }
        )

    # dex:field attribute-key:application-number value-type:string editable:false description:"Application number" ui-slot:title
    # dex:field attribute-key:traveler value-type:string editable:false description:"Traveler" ui-slot:subtitle
    # dex:field attribute-key:application-status value-type:string editable:false description:"Application status" ui-slot:status
    # dex:field attribute-key:check-status value-type:string editable:false description:"Consulate check status"
    # dex:field attribute-key:documents value-type:string-array editable:false description:"Documents"
    # dex:field attribute-key:case-number value-type:string editable:false description:"Consulate case number"
    # dex:field attribute-key:pickup-slot value-type:string editable:false description:"Passport pickup slot"
    @rpc(name="GetDexDisplay")
    def get_dex_display(self, context: Context) -> RPCResult[dict[str, Any]]:
        return RPCResult(
            {
                "application-number": APPLICATION_NUMBER.get(context),
                "traveler": TRAVELER.get(context),
                "application-status": APPLICATION_STATUS.get(context),
                "check-status": CHECK_STATUS.get(context),
                "documents": DOCUMENTS.get(context),
                "case-number": CASE_NUMBER.get(context),
                "pickup-slot": PICKUP_SLOT.get(context),
            }
        )
