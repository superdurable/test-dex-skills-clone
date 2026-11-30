"""Translation service on Dex.

Flows
  DocumentSubmission  one per submitted document (Flow ID = submission number).
                      Offers the document to its vendor account until the account
                      has started the translation; never gives up.
  VendorAccountIntake one per vendor account (Flow ID = vendor-account-<n>), one run per
                      "intake". Holds the bounded waiting list (500) and 25 worker
                      chains (max 25 running). Can be closed; a later document reopens it.
  TranslationJob      one per document (Flow ID = translation number T-<id>, derived from
                      the submission number S-<id>). Calls the vendor once, idempotently.
"""
from __future__ import annotations

import asyncio
import hashlib
import os
from dataclasses import dataclass
from datetime import timedelta

import httpx

from dex import (
    AsyncClient, AsyncContext, Attribute, Channel, Context, Flow, FlowAlreadyStartedError,
    FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowStatus, IdReusePolicy,
    LongPollTimeoutError, PersistenceSchema, RetryPolicy, RPCInvokeOptions, RPCResult,
    StartFlowOptions, Step, StepDecision, StepList, StepMovement, StepOptions, Timer, Wait,
    RpcLockConflictError, dead_end, force_complete, force_fail, go_to, go_to_many,
    graceful_complete, rpc,
)

ACCOUNT_NAMES = ["account-1", "account-2", "account-3", "account-4"]
MAX_RUNNING = 25
MAX_WAITING = 500
OFFER_RETRY_SECONDS = 10      # account full / closing: offer again later
CONFIRM_POLL_SECONDS = 10     # submission checks that its job started
PARKED_POLL_SECONDS = 20      # document handed back by a closed account waits for reopening
VENDOR_CALL_LIMIT = timedelta(hours=7)   # vendor answers within 6 hours


def account_for_customer(customer_id: str) -> str:
    """Stable mapping: all documents of one customer go to the same account."""
    digest = hashlib.sha256(customer_id.encode()).digest()
    return ACCOUNT_NAMES[int.from_bytes(digest[:8], "big") % len(ACCOUNT_NAMES)]


def translation_number(submission_number: str) -> str:
    """Translation number (Flow ID of the job) derived from the submission number."""
    return "T-" + submission_number.removeprefix("S-")


def account_flow_id(account: str) -> str:
    return f"vendor-account-{account}"


# ---------------------------------------------------------------- payloads
@dataclass(frozen=True)
class DocRequest:
    submission_number: str
    customer_id: str
    document_name: str
    target_language: str
    account: str


@dataclass(frozen=True)
class AccountState:
    waiting: int = 0
    running: int = 0
    closing: bool = False


@dataclass(frozen=True)
class AccountStart:
    account: str


@dataclass(frozen=True)
class OfferReply:
    outcome: str          # accepted | full | closing
    run_id: str = ""


@dataclass(frozen=True)
class OfferInput:
    request: DocRequest
    attempt: int = 0
    delay_seconds: int = 0
    may_open: bool = True


@dataclass(frozen=True)
class ConfirmInput:
    request: DocRequest
    account_run_id: str


@dataclass(frozen=True)
class JobResult:
    vendor_job_id: str
    status: str


class Services:
    """Late-bound holder: Flows are registered before the Client exists."""
    client: AsyncClient | None = None
    account_flow: "VendorAccountIntake"
    job_flow: "TranslationJob"
    vendor_url: str = ""

    def need_client(self) -> AsyncClient:
        assert self.client is not None
        return self.client


# ================================================================ TranslationJob
JOB_RESULT = Attribute("job-result", JobResult)


class Translate(Step[DocRequest]):
    def __init__(self, services: Services) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=VENDOR_CALL_LIMIT + timedelta(minutes=10),
            heartbeat_timeout=timedelta(minutes=2),
            # keep trying for a long time; a document must not be dropped
            execute_retry=RetryPolicy(maximum_interval=timedelta(minutes=1),
                                      total_duration=timedelta(days=30)),
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: DocRequest
    ) -> StepDecision:
        # The idempotency key is the translation number: stable across retries,
        # overlapping attempts and time travel; the vendor treats repeats as one.
        body = {
            "idempotency_key": f"translation-{context.flow_id}",
            "account": input.account,
            "submission_number": input.submission_number,
            "customer_id": input.customer_id,
            "document_name": input.document_name,
            "target_language": input.target_language,
        }
        async with httpx.AsyncClient(timeout=VENDOR_CALL_LIMIT.total_seconds()) as http:
            call = asyncio.create_task(
                http.post(self.services.vendor_url + "/vendor/translations", json=body))
            try:
                beats = 0
                while not call.done():
                    await asyncio.wait({call}, timeout=20)
                    beats += 1
                    await context.heartbeat(beats)
                response = call.result()
            except BaseException:
                call.cancel()
                raise
        if 400 <= response.status_code < 500 and response.status_code not in (408, 409, 425, 429):
            return force_fail(f"vendor rejected translation: {response.text[:300]}")
        response.raise_for_status()   # 5xx etc: retried by Dex
        data = response.json()
        result = JobResult(str(data.get("vendor_job_id", "")), str(data.get("status", "")))
        JOB_RESULT.set(context, result)
        return graceful_complete(result)


class TranslationJob(Flow[DocRequest]):
    def __init__(self, services: Services) -> None:
        self.translate = Translate(services)

    def get_steps(self) -> StepList[DocRequest]:
        return StepList.start_step(self.translate)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(JOB_RESULT)


# ================================================================ VendorAccountIntake
STATE = Attribute("account-state", AccountState)
WAITING = Channel("waiting-documents", DocRequest)


class Init(Step[AccountStart]):
    def __init__(self, take: "Take") -> None:
        self.take = take

    def execute(self, context: Context, input: AccountStart) -> StepDecision:
        STATE.set(context, AccountState())
        return go_to_many(*[StepMovement.of(self.take, None) for _ in range(MAX_RUNNING)])


class Take(Step[None]):
    """One worker slot: takes the next waiting document, unless the intake is closing."""

    def __init__(self, run_job: "RunJob") -> None:
        self.run_job = run_job

    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(WAITING.for_one())

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE.lock(),))

    def execute(self, context: Context, input: None) -> StepDecision:
        request = WAITING.results(context)[0]
        state = STATE.get(context)
        if state.closing:
            return dead_end()   # handed back: the submission re-offers it after reopening
        STATE.set(context, AccountState(max(0, state.waiting - 1), state.running + 1, False))
        return go_to(self.run_job, request)


class RunJob(Step[DocRequest]):
    def __init__(self, services: Services, monitor: "Monitor") -> None:
        self.services, self.monitor = services, monitor

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_retry=RetryPolicy(maximum_interval=timedelta(seconds=30),
                                                     total_duration=timedelta(days=30)))

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: DocRequest
    ) -> StepDecision:
        try:
            await self.services.need_client().start_flow(
                self.services.job_flow, translation_number(input.submission_number), input,
                StartFlowOptions(request_id=f"start-{input.submission_number}",
                                 ignore_already_started=True))
        except FlowAlreadyStartedError:
            pass   # already started by an earlier attempt / re-offer
        return go_to(self.monitor, translation_number(input.submission_number))


class Monitor(Step[str]):
    """Holds the slot until the job's run is closed (learned from its run status)."""

    def __init__(self, services: Services, release: "Release") -> None:
        self.services, self.release = services, release

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(hours=12),
            heartbeat_timeout=timedelta(minutes=2),
            execute_retry=RetryPolicy(maximum_interval=timedelta(seconds=30),
                                      total_duration=timedelta(days=30)),
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: str
    ) -> StepDecision:
        client = self.services.need_client()
        beats = 0
        while True:
            try:
                await client.wait_for_flow(input, timedelta(seconds=20))
                return go_to(self.release, None)
            except LongPollTimeoutError:
                beats += 1
                await context.heartbeat(beats)


class Release(Step[None]):
    def __init__(self, take: Take, shutdown: "Shutdown") -> None:
        self.take, self.shutdown = take, shutdown

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE.lock(),))

    def execute(self, context: Context, input: None) -> StepDecision:
        state = STATE.get(context)
        running = max(0, state.running - 1)
        STATE.set(context, AccountState(state.waiting, running, state.closing))
        if state.closing:
            return go_to(self.shutdown, None) if running == 0 else dead_end()
        return go_to(self.take, None)


class Shutdown(Step[None]):
    def execute(self, context: Context, input: None) -> StepDecision:
        return force_complete("closed")


class VendorAccountIntake(Flow[AccountStart]):
    def __init__(self, services: Services) -> None:
        self.shutdown = Shutdown()
        self.take = Take(None)  # type: ignore[arg-type]
        self.release = Release(self.take, self.shutdown)
        self.monitor = Monitor(services, self.release)
        self.run_job = RunJob(services, self.monitor)
        self.take.run_job = self.run_job
        self.init = Init(self.take)

    def get_steps(self) -> StepList[AccountStart]:
        return StepList.start_step(self.init).other_steps(
            self.take, self.run_job, self.monitor, self.release, self.shutdown)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATE, WAITING)

    @rpc(timeout=timedelta(seconds=20), lock_attributes=(STATE.lock(),))
    def offer_document(self, context: Context, request: DocRequest) -> RPCResult[OfferReply]:
        state = STATE.get(context)
        if state.closing:
            return RPCResult(OfferReply("closing"))
        if state.waiting >= MAX_WAITING:
            return RPCResult(OfferReply("full"))
        WAITING.publish(context, request)
        STATE.set(context, AccountState(state.waiting + 1, state.running, False))
        return RPCResult(OfferReply("accepted", context.run_id))

    @rpc(timeout=timedelta(seconds=20), lock_attributes=(STATE.lock(),))
    def close_intake(self, context: Context) -> RPCResult[str]:
        state = STATE.get(context)
        if state.closing:
            return RPCResult("closing")
        STATE.set(context, AccountState(state.waiting, state.running, True))
        if state.running == 0:
            return RPCResult("closing", next_steps=(StepMovement.of(self.shutdown, None),))
        return RPCResult("closing")


# ================================================================ DocumentSubmission
SUBMISSION_STATUS = Attribute("submission-status", str)


def _offer_options(number: str, attempt: int) -> RPCInvokeOptions:
    return RPCInvokeOptions(request_id=f"offer-{number}-{attempt}")


class Offer(Step[OfferInput]):
    def __init__(self, services: Services) -> None:
        self.services = services
        self.confirm: Confirm
        self.parked: Parked

    def wait_for(self, context: Context, input: OfferInput) -> Wait:
        if input.delay_seconds > 0:
            return Wait.until(Timer.by_duration(timedelta(seconds=input.delay_seconds)))
        return Wait.skip_immediately()

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_retry=RetryPolicy(maximum_interval=timedelta(seconds=30),
                                                     total_duration=timedelta(days=365)))

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: OfferInput
    ) -> StepDecision:
        client, req = self.services.need_client(), input.request
        flow_id = account_flow_id(req.account)
        if input.may_open:
            try:   # a document sent to a closed account opens it again
                await client.start_flow(
                    self.services.account_flow, flow_id, AccountStart(req.account),
                    StartFlowOptions(id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING))
            except FlowAlreadyStartedError:
                pass
        try:
            reply = await client.invoke_rpc(
                self.services.account_flow.offer_document, flow_id, req,
                options=_offer_options(req.submission_number, input.attempt))
        except (FlowNotActiveOrNotFoundError, FlowNotFoundError):
            reply = OfferReply("closing")
        except RpcLockConflictError:
            return go_to(self, OfferInput(req, input.attempt, 2, input.may_open))
        nxt = input.attempt + 1
        if reply.outcome == "accepted":
            SUBMISSION_STATUS.set(context, "queued")
            return go_to(self.confirm, ConfirmInput(req, reply.run_id))
        if reply.outcome == "closing" and not input.may_open:
            return go_to(self.parked, req)
        SUBMISSION_STATUS.set(context, "waiting-for-account" if reply.outcome == "full" else "account-closing")
        return go_to(self, OfferInput(req, nxt, OFFER_RETRY_SECONDS, input.may_open))


class Confirm(Step[ConfirmInput]):
    """Keeps the document owned until its translation job exists."""

    def __init__(self, services: Services) -> None:
        self.services = services
        self.offer: Offer
        self.parked: Parked

    def wait_for(self, context: Context, input: ConfirmInput) -> Wait:
        return Wait.until(Timer.by_duration(timedelta(seconds=CONFIRM_POLL_SECONDS)))

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: ConfirmInput
    ) -> StepDecision:
        client, req = self.services.need_client(), input.request
        try:
            await client.describe_flow(translation_number(req.submission_number))
            SUBMISSION_STATUS.set(context, "started")
            return graceful_complete(req.submission_number)
        except FlowNotFoundError:
            pass
        try:
            info = await client.describe_flow(account_flow_id(req.account))
            if info.status is FlowStatus.RUNNING and info.run_id == input.account_run_id:
                return go_to(self, input)
        except FlowNotFoundError:
            pass
        SUBMISSION_STATUS.set(context, "returned-by-account")
        return go_to(self.parked, req)


class Parked(Step[DocRequest]):
    """Waits until the account is open again; never reopens a closed account itself."""

    def __init__(self, services: Services) -> None:
        self.services = services
        self.offer: Offer

    def wait_for(self, context: Context, input: DocRequest) -> Wait:
        return Wait.until(Timer.by_duration(timedelta(seconds=PARKED_POLL_SECONDS)))

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: DocRequest
    ) -> StepDecision:
        client = self.services.need_client()
        flow_id = account_flow_id(input.account)
        try:
            info = await client.describe_flow(flow_id)
            if info.status is FlowStatus.RUNNING:
                values = await client.get_attributes(flow_id, STATE)
                if not values.get(STATE, AccountState()).closing:
                    # unique attempt number per re-offer round: run id keeps request ids distinct
                    return go_to(self.offer, OfferInput(input, _round(info.run_id), 0, False))
        except FlowNotFoundError:
            pass
        return go_to(self, input)


def _round(run_id: str) -> int:
    return int(hashlib.sha256(run_id.encode()).hexdigest()[:8], 16)


class DocumentSubmission(Flow[DocRequest]):
    def __init__(self, services: Services) -> None:
        self.offer = Offer(services)
        self.confirm = Confirm(services)
        self.parked = Parked(services)
        self.offer.confirm = self.confirm
        self.offer.parked = self.parked
        self.confirm.offer = self.offer
        self.confirm.parked = self.parked
        self.parked.offer = self.offer
        self.start = SubmitStart(self.offer)

    def get_steps(self) -> StepList[DocRequest]:
        return StepList.start_step(self.start).other_steps(self.offer, self.confirm, self.parked)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(SUBMISSION_STATUS)


class SubmitStart(Step[DocRequest]):
    def __init__(self, offer: Offer) -> None:
        self.offer = offer

    def execute(self, context: Context, input: DocRequest) -> StepDecision:
        SUBMISSION_STATUS.set(context, "submitted")
        return go_to(self.offer, OfferInput(input))


# ================================================================ composition
def build_flows(vendor_url: str) -> tuple[Services, list[Flow]]:
    services = Services()
    services.vendor_url = vendor_url.rstrip("/")
    services.job_flow = TranslationJob(services)
    services.account_flow = VendorAccountIntake(services)
    submission = DocumentSubmission(services)
    services.submission_flow = submission  # type: ignore[attr-defined]
    return services, [submission, services.account_flow, services.job_flow]
