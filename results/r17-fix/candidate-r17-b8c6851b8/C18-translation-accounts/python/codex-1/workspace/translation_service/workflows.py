from __future__ import annotations

import asyncio
import hashlib
import logging
import time
import uuid
from dataclasses import dataclass, replace
from datetime import timedelta

import httpx
from dex import (
    AsyncClient, AsyncContext, Attribute, Channel, Context, DexServiceError,
    Flow, FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError,
    FlowNotFoundError, FlowStatus, IdReusePolicy, PersistenceSchema, RetryPolicy,
    RPCResult, StartFlowOptions, Step, StepDecision, StepList, StepMovement,
    StepOptions, Timer, Wait, WaitForFailurePolicy, dead_end, force_complete, go_to,
    graceful_complete, rpc,
)

ACCOUNTS = tuple(f"account-{index}" for index in range(1, 5))
MAX_RUNNING = 25
MAX_WAITING = 500
VENDOR_BOUND = timedelta(hours=6)
DEX_CALL_SECONDS = 20
COORDINATION_RETRY = RetryPolicy(total_duration=timedelta(days=365))
LOG = logging.getLogger(__name__)


def account_for(customer_id: str) -> str:
    digest = hashlib.sha256(customer_id.encode()).digest()
    return ACCOUNTS[int.from_bytes(digest, "big") % len(ACCOUNTS)]


@dataclass(frozen=True)
class Document:
    submission_number: str
    translation_number: str
    account: str
    customer_id: str
    document_name: str
    target_language: str


@dataclass(frozen=True)
class Ticket:
    translation_number: str
    translation_run: str
    attempt: int


@dataclass(frozen=True)
class Lease:
    intake_run: str
    attempt: int


@dataclass(frozen=True)
class JobProgress:
    attempt: int = 1
    status: str = "waiting"
    intake_run: str = ""
    vendor_job_id: str = ""
    error: str = ""


@dataclass(frozen=True)
class VendorOutcome:
    vendor_job_id: str = ""
    error: str = ""


@dataclass(frozen=True)
class Offer:
    attempt: int
    intake_run: str = ""
    delayed: bool = False


@dataclass(frozen=True)
class Slot:
    ticket: Ticket
    hold_until: float = 0.0


@dataclass(frozen=True)
class Observation:
    slot: Slot
    releasable: bool = False


@dataclass(frozen=True)
class IntakeState:
    phase: str
    waiting: list[Ticket]
    slots: list[Slot]


@dataclass(frozen=True)
class IntakeView:
    phase: str
    waiting: int = 0
    running: int = 0


RECEIPT = Attribute("submission-document", Document)
TRANSLATION_NUMBER = Attribute("translation-number", str)
DOCUMENT = Attribute("translation-document", Document)
PROGRESS = Attribute("translation-progress", JobProgress, writes_require_lock=True)
INTAKE = Attribute("intake-state", IntakeState, writes_require_lock=True)
VIEW = Attribute("intake-view", IntakeView, writes_require_lock=INTAKE)
PULSE = Channel("intake-updated", type(None), publishes_require_lock=INTAKE)


def save_intake(context: Context, state: IntakeState) -> IntakeView:
    view = IntakeView(state.phase, len(state.waiting), len(state.slots))
    INTAKE.set(context, state)
    VIEW.set(context, view)
    return view


def wake_intake(context: Context) -> None:
    if PULSE.size(context) == 0:
        PULSE.publish(context, None)


class Services:
    """Worker-side dependencies shared by the registered Flow definitions."""

    client: AsyncClient
    http: httpx.AsyncClient
    account: AccountIntake
    translation: Translation

    def __init__(self, poll_seconds: int):
        self.poll_interval = timedelta(seconds=poll_seconds)

    async def open_intake(self, account: str) -> str:
        return await self.client.start_flow(
            self.account, account, [],
            StartFlowOptions(
                id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING,
                request_id=uuid.uuid4().hex,
            )
            .with_attribute(INTAKE, IntakeState("open", [], []))
            .with_attribute(VIEW, IntakeView("open")),
        )


# dex:group group-id:submission group-label:"Submission"
# dex:explanation text:"Create the independently addressable translation and confirm the receipt."
class CreateTranslation(Step[None]):
    def __init__(self, services: Services):
        self.services = services

    def get_step_options(self) -> StepOptions:
        return StepOptions().on_execute_failure_proceed_to(RevisitSubmission)

    async def execute(self, context: AsyncContext, input: None) -> StepDecision:
        document = RECEIPT.get(context)
        try:
            async with asyncio.timeout(DEX_CALL_SECONDS):
                await self.services.client.start_flow(
                    self.services.translation, document.translation_number, Offer(1),
                    StartFlowOptions(
                        id_reuse_policy=IdReusePolicy.DISALLOW,
                        request_id=f"create:{document.submission_number}",
                        ignore_already_started=True,
                    )
                    .with_attribute(DOCUMENT, document)
                    .with_attribute(PROGRESS, JobProgress()),
                )
        except (DexServiceError, TimeoutError) as error:
            LOG.warning("Translation creation will be retried for %s (%s)",
                        document.submission_number, type(error).__name__)
            return go_to(RevisitSubmission, None)
        TRANSLATION_NUMBER.set(context, document.translation_number)
        return graceful_complete(document.translation_number)


# dex:group group-id:submission group-label:"Submission"
# dex:explanation text:"Wait durably before reconciling an unconfirmed translation creation."
class RevisitSubmission(Step[None]):
    def __init__(self, services: Services):
        self.services = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            wait_for_failure=WaitForFailurePolicy.PROCEED,
            execute_retry=COORDINATION_RETRY,
        )

    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(Timer.by_duration(self.services.poll_interval))

    def execute(self, context: Context, input: None) -> StepDecision:
        return go_to(CreateTranslation, None)


class Submission(Flow[None]):
    def __init__(self, services: Services):
        self.create = CreateTranslation(services)
        self.revisit = RevisitSubmission(services)

    def get_steps(self) -> StepList[None]:
        return StepList.start_step(self.create).other_steps(self.revisit)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(RECEIPT, TRANSLATION_NUMBER)


# dex:group group-id:admission group-label:"Admission"
# dex:explanation text:"Offer the ticket to its account and re-offer if the run shuts down or refuses it."
class OfferTranslation(Step[Offer]):
    def __init__(self, services: Services):
        self.services = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            wait_for_failure=WaitForFailurePolicy.PROCEED,
        ).on_execute_failure_proceed_to(ReofferTranslation)

    def wait_for(self, context: Context, input: Offer) -> Wait:
        if input.delayed:
            spread = max(1, int(self.services.poll_interval.total_seconds()))
            digest = hashlib.sha256(context.flow_id.encode()).digest()
            jitter = int.from_bytes(digest[:4], "big") % spread
            return Wait.until(Timer.by_duration(self.services.poll_interval + timedelta(seconds=jitter)))
        return Wait.skip_immediately()

    async def execute(self, context: AsyncContext, input: Offer) -> StepDecision:
        document = DOCUMENT.get(context)
        progress = PROGRESS.get(context)
        ticket = Ticket(context.flow_id, context.run_id, input.attempt)
        if progress.attempt != input.attempt or progress.status == "stopped":
            return go_to(WithdrawTicket, ticket)
        if progress.status != "waiting":
            return dead_end()

        intake_run = input.intake_run
        try:
            async with asyncio.timeout(DEX_CALL_SECONDS):
                if intake_run:
                    values = await self.services.client.get_attributes(
                        document.account, VIEW, run_id=intake_run,
                    )
                    if values[VIEW].phase == "open":
                        return go_to(OfferTranslation, Offer(input.attempt, intake_run, True))
                    intake_run = ""
                intake_run = await self.offer(document.account, ticket)
        except (FlowNotFoundError, FlowClosingError, FlowNotActiveOrNotFoundError):
            intake_run = ""
        except (DexServiceError, TimeoutError) as error:
            LOG.debug("Admission will be retried for %s (%s)", context.flow_id, type(error).__name__)
        return go_to(OfferTranslation, Offer(input.attempt, intake_run, True))

    async def offer(self, account: str, ticket: Ticket) -> str:
        client = self.services.client
        admit = self.services.account.admit_ticket
        try:
            return await client.invoke_rpc(admit, account, ticket)
        except (FlowNotFoundError, FlowNotActiveOrNotFoundError):
            try:
                run_id = await self.services.open_intake(account)
            except FlowAlreadyStartedError:
                return await client.invoke_rpc(admit, account, ticket)
            return await client.invoke_rpc(admit, account, ticket, run_id=run_id)


# dex:group group-id:admission group-label:"Admission"
# dex:explanation text:"Rearm the durable offer after an interrupted dispatch attempt."
class ReofferTranslation(Step[Offer]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_retry=COORDINATION_RETRY)

    def execute(self, context: Context, input: Offer) -> StepDecision:
        return go_to(OfferTranslation, replace(input, delayed=True))


# dex:group group-id:admission group-label:"Admission"
# dex:explanation text:"Remove a stopped attempt from the waiting list."
class WithdrawTicket(Step[Ticket]):
    def __init__(self, services: Services):
        self.services = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_retry=COORDINATION_RETRY)

    async def execute(self, context: AsyncContext, input: Ticket) -> StepDecision:
        document = DOCUMENT.get(context)
        try:
            async with asyncio.timeout(DEX_CALL_SECONDS):
                await self.services.client.invoke_rpc(
                    self.services.account.withdraw_ticket, document.account, input,
                )
        except (FlowNotFoundError, FlowNotActiveOrNotFoundError, FlowClosingError):
            pass
        return dead_end()


# dex:group group-id:vendor group-label:"Vendor translation"
# dex:explanation text:"Translate the document under its assigned account using a stable vendor reference."
class CallVendor(Step[None]):
    def __init__(self, services: Services):
        self.services = services

    def get_step_options(self) -> StepOptions:
        method_timeout = VENDOR_BOUND + timedelta(minutes=2)
        return StepOptions(
            execute_method_timeout=method_timeout,
            heartbeat_timeout=method_timeout,
            execute_retry=RetryPolicy(
                maximum_attempts=3, total_duration=timedelta(hours=19),
            ),
        ).on_execute_failure_proceed_to(SettleVendorCall)

    async def execute(self, context: AsyncContext, input: None) -> StepDecision:
        document = DOCUMENT.get(context)
        progress = PROGRESS.get(context)
        if context.attempt > 1:
            async with asyncio.timeout(DEX_CALL_SECONDS):
                values = await self.services.client.get_attributes(
                    context.flow_id, PROGRESS, run_id=context.run_id,
                )
                progress = values[PROGRESS]
        if progress.status == "stopping":
            if context.attempt > 1:
                return go_to(SettleVendorCall, None)
            return go_to(FinishTranslation, VendorOutcome())

        async with asyncio.timeout(VENDOR_BOUND.total_seconds() + 30):
            response = await self.services.http.post(
                "/vendor/translations",
                json={
                    "idempotency_key": document.translation_number,
                    "account": document.account,
                    "submission_number": document.submission_number,
                    "customer_id": document.customer_id,
                    "document_name": document.document_name,
                    "target_language": document.target_language,
                },
            )

        if 400 <= response.status_code < 500 and response.status_code not in (408, 429):
            if context.attempt > 1:
                return go_to(SettleVendorCall, None)
            return go_to(FinishTranslation, VendorOutcome(error=f"Vendor HTTP {response.status_code}"))
        response.raise_for_status()
        result = response.json()
        vendor_job_id = result.get("vendor_job_id")
        if (
            result.get("status") != "translated"
            or result.get("submission_number") != document.submission_number
            or result.get("target_language") != document.target_language
            or not isinstance(vendor_job_id, str)
            or not vendor_job_id
        ):
            raise ValueError("Invalid translation vendor response")
        return go_to(FinishTranslation, VendorOutcome(vendor_job_id=vendor_job_id))


# dex:group group-id:vendor group-label:"Vendor translation"
# dex:explanation text:"Keep the reservation while an unconfirmed vendor call might still be running."
class SettleVendorCall(Step[None]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            wait_for_failure=WaitForFailurePolicy.PROCEED,
            execute_retry=COORDINATION_RETRY,
        )

    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(Timer.by_duration(VENDOR_BOUND))

    def execute(self, context: Context, input: None) -> StepDecision:
        if context.wait_for_method_failed():
            return go_to(SettleVendorCall, None)
        return go_to(FinishTranslation, VendorOutcome(error="Vendor outcome unconfirmed after retries"))


# dex:group group-id:vendor group-label:"Vendor translation"
# dex:explanation text:"Record the vendor result and settle the active attempt."
class FinishTranslation(Step[VendorOutcome]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_lock_attributes=(PROGRESS.lock(),),
            execute_retry=COORDINATION_RETRY,
        )

    def execute(self, context: Context, input: VendorOutcome) -> StepDecision:
        progress = PROGRESS.get(context)
        if progress.status == "stopping":
            status = "stopped"
        else:
            status = "failed" if input.error else "translated"
        PROGRESS.set(context, replace(
            progress, status=status, vendor_job_id=input.vendor_job_id, error=input.error,
        ))
        if status == "translated":
            return graceful_complete(input)
        return dead_end()


class Translation(Flow[Offer]):
    def __init__(self, services: Services):
        self.offer = OfferTranslation(services)
        self.reoffer = ReofferTranslation()
        self.withdraw = WithdrawTicket(services)
        self.call_vendor = CallVendor(services)
        self.settle = SettleVendorCall()
        self.finish = FinishTranslation()

    def get_steps(self) -> StepList[Offer]:
        return StepList.start_step(self.offer).other_steps(
            self.reoffer, self.withdraw, self.call_vendor, self.settle, self.finish,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(DOCUMENT, PROGRESS)

    @rpc(lock_attributes=(PROGRESS.lock(),))
    def grant_slot(self, context: Context, input: Lease) -> RPCResult[bool]:
        progress = PROGRESS.get(context)
        if input.attempt != progress.attempt:
            return RPCResult(False)
        if progress.status != "waiting":
            return RPCResult(
                progress.intake_run == input.intake_run and progress.status in ("running", "stopping"),
            )
        PROGRESS.set(context, replace(progress, status="running", intake_run=input.intake_run))
        return RPCResult(
            True, next_steps=(StepMovement.of(self.call_vendor, None),),
        ).with_canceling_steps(self.offer)

    @rpc(lock_attributes=(PROGRESS.lock(),))
    def stop_translation(self, context: Context, attempt: int) -> RPCResult[JobProgress]:
        progress = PROGRESS.get(context)
        if progress.attempt == attempt and progress.status in ("waiting", "running"):
            status = "stopped" if progress.status == "waiting" else "stopping"
            progress = replace(progress, status=status)
            PROGRESS.set(context, progress)
            if status == "stopped":
                ticket = Ticket(context.flow_id, context.run_id, attempt)
                return RPCResult(progress, next_steps=(StepMovement.of(self.withdraw, ticket),))
        return RPCResult(progress)

    @rpc(lock_attributes=(PROGRESS.lock(),))
    def retry_translation(self, context: Context, attempt: int) -> RPCResult[JobProgress]:
        progress = PROGRESS.get(context)
        if progress.attempt != attempt or progress.status not in ("failed", "stopped"):
            return RPCResult(progress)
        progress = JobProgress(attempt=progress.attempt + 1)
        PROGRESS.set(context, progress)
        return RPCResult(progress, next_steps=(StepMovement.of(self.offer, Offer(progress.attempt)),))


# dex:group group-id:intake group-label:"Account intake"
# dex:explanation text:"Apply observations and reserve up to the available capacity in FIFO order."
class PlanIntake(Step[list[Observation]]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_lock_attributes=(INTAKE.lock(),),
            execute_retry=COORDINATION_RETRY,
        )

    def execute(self, context: Context, input: list[Observation]) -> StepDecision:
        state = INTAKE.get(context)
        observed = {item.slot.ticket: item for item in input}
        slots = []
        for slot in state.slots:
            item = observed.get(slot.ticket)
            if item is None:
                slots.append(slot)
            elif not item.releasable:
                slots.append(item.slot)

        if state.phase == "closing" and not slots:
            save_intake(context, IntakeState("closed", [], []))
            return force_complete()

        waiting = state.waiting
        reserved = []
        if state.phase == "open":
            free = MAX_RUNNING - len(slots)
            reserved = [Slot(ticket) for ticket in waiting[:free]]
            waiting = waiting[free:]
        updated = IntakeState(state.phase, waiting, slots + reserved)
        if updated != state:
            save_intake(context, updated)
        return go_to(ServiceIntake, bool(reserved))


# dex:group group-id:intake group-label:"Account intake"
# dex:explanation text:"Grant and reconcile reserved slots through the independently tracked translations."
class ServiceIntake(Step[bool]):
    def __init__(self, services: Services):
        self.services = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            wait_for_failure=WaitForFailurePolicy.PROCEED,
            execute_retry=COORDINATION_RETRY,
        )

    def wait_for(self, context: Context, input: bool) -> Wait:
        if input:
            return Wait.skip_immediately()
        if INTAKE.get(context).slots:
            return Wait.any_of(PULSE.for_one(), Timer.by_duration(self.services.poll_interval))
        return Wait.until(PULSE.for_one())

    async def execute(self, context: AsyncContext, input: bool) -> StepDecision:
        state = INTAKE.get(context)
        try:
            async with asyncio.timeout(DEX_CALL_SECONDS):
                observations = await asyncio.gather(
                    *(self.observe(context.run_id, slot) for slot in state.slots),
                )
        except TimeoutError:
            observations = []
        return go_to(PlanIntake, observations)

    async def observe(self, intake_run: str, slot: Slot) -> Observation:
        if slot.hold_until:
            return Observation(slot, releasable=time.time() >= slot.hold_until)
        ticket = slot.ticket
        client = self.services.client
        try:
            values = await client.get_attributes(
                ticket.translation_number, PROGRESS, run_id=ticket.translation_run,
            )
            progress = values[PROGRESS]
            if progress.attempt != ticket.attempt or progress.status in ("stopped", "failed", "translated"):
                return Observation(slot, releasable=True)
            if progress.status == "waiting":
                granted = await client.invoke_rpc(
                    self.services.translation.grant_slot, ticket.translation_number,
                    Lease(intake_run, ticket.attempt), run_id=ticket.translation_run,
                )
                return Observation(slot, releasable=not granted)
            if progress.intake_run != intake_run:
                return Observation(slot, releasable=True)

            run = await client.describe_flow(ticket.translation_number, run_id=ticket.translation_run)
            if run.status == FlowStatus.RUNNING:
                return Observation(slot)
            # A successful finish may have committed between the two reads.
            values = await client.get_attributes(
                ticket.translation_number, PROGRESS, run_id=ticket.translation_run,
            )
            if values[PROGRESS].status in ("stopped", "failed", "translated"):
                return Observation(slot, releasable=True)
        except (FlowNotFoundError, FlowNotActiveOrNotFoundError):
            # A raw Dex stop or a missing run can leave work at the vendor.
            pass
        except DexServiceError as error:
            LOG.debug("Slot reconciliation will be retried for %s (%s)", ticket.translation_number, error.code)
            return Observation(slot)

        return Observation(replace(slot, hold_until=time.time() + VENDOR_BOUND.total_seconds()))


class AccountIntake(Flow[list[Observation]]):
    def __init__(self, services: Services):
        self.plan = PlanIntake()
        self.service = ServiceIntake(services)

    def get_steps(self) -> StepList[list[Observation]]:
        return StepList.start_step(self.plan).other_steps(self.service)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(INTAKE, VIEW, PULSE)

    @rpc(lock_attributes=(INTAKE.lock(),))
    def admit_ticket(self, context: Context, ticket: Ticket) -> RPCResult[str]:
        state = INTAKE.get(context)
        if state.phase != "open":
            return RPCResult("")
        if ticket in state.waiting or any(slot.ticket == ticket for slot in state.slots):
            return RPCResult(context.run_id)
        if len(state.waiting) >= MAX_WAITING:
            return RPCResult("")
        save_intake(context, replace(state, waiting=[*state.waiting, ticket]))
        wake_intake(context)
        return RPCResult(context.run_id)

    @rpc(lock_attributes=(INTAKE.lock(),))
    def withdraw_ticket(self, context: Context, ticket: Ticket) -> RPCResult[bool]:
        state = INTAKE.get(context)
        if ticket not in state.waiting:
            return RPCResult(False)
        save_intake(context, replace(state, waiting=[item for item in state.waiting if item != ticket]))
        return RPCResult(True)

    @rpc(lock_attributes=(INTAKE.lock(),))
    def close_intake(self, context: Context) -> RPCResult[IntakeView]:
        state = INTAKE.get(context)
        if state.phase != "open":
            return RPCResult(VIEW.get(context))
        view = save_intake(context, replace(state, phase="closing", waiting=[]))
        wake_intake(context)
        return RPCResult(view)
