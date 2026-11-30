"""Flows: TranslationJobFlow (one document), SubmissionFlow (durable offer of one document to
its account) and VendorAccountFlow (one long-lived Flow per vendor account: bounded waiting
list, bounded concurrency, closable intake)."""
from __future__ import annotations

import asyncio
from dataclasses import dataclass
from datetime import timedelta
from typing import Any
from uuid import uuid4

import httpx
from dex import (
    AsyncClient, AsyncContext, Attribute, Channel, Context, DexServiceError, Flow,
    FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError,
    FlowStatus, IdReusePolicy, PersistenceSchema, RequestTimeoutError, RetryPolicy, RPCResult,
    RpcLockConflictError, StartFlowOptions, Step, StepDecision, StepList, StepMovement,
    StepOptions, Timer, Wait, dead_end, force_fail, go_to, go_to_many, graceful_complete,
    graceful_completion_requested, rpc,
)

from . import config
from .models import (
    AccountInput, AccountState, DocumentRequest, JobInput, JobResult, SubmissionInput, WatchInput,
)


class Deps:
    """Late-bound collaborators shared by the Steps (Flows and Client reference each other)."""
    client: AsyncClient
    job_flow: "TranslationJobFlow"
    submission_flow: "SubmissionFlow"
    account_flow: "VendorAccountFlow"


# --------------------------------------------------------------------------- translation job

JOB_STATUS = Attribute("job-status", str)
JOB_VENDOR_ID = Attribute("job-vendor-job-id", str)
JOB_REQUEST = Attribute("job-request", JobInput)

_PERMANENT_HTTP = {400, 401, 403, 404, 409, 410, 422}


# dex:group group-id:translate group-label:"Translate"
# dex:explanation text:"Call the vendor service once per translation number; the vendor deduplicates by reference."
class Translate(Step[JobInput]):
    def get_step_options(self) -> StepOptions:
        # One vendor call answers within 6 hours; the call is kept alive with heartbeats.
        return StepOptions(
            execute_method_timeout=timedelta(hours=7),
            execute_retry=RetryPolicy(total_duration=timedelta(days=3)),
        ).on_execute_failure_proceed_to(RecordFailure)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: JobInput
    ) -> StepDecision:
        call = asyncio.create_task(self._call_vendor(input))
        try:
            while True:
                done, _ = await asyncio.wait({call}, timeout=15)
                if done:
                    break
                if context.is_cancellation_requested():
                    call.cancel()
                    raise asyncio.CancelledError()
                await context.heartbeat()
        finally:
            if not call.done():
                call.cancel()
        outcome = call.result()
        if isinstance(outcome, int):  # permanent vendor refusal: route, do not retry
            return go_to(RecordFailure, input)
        JOB_STATUS.set(context, "translated")
        JOB_VENDOR_ID.set(context, outcome)
        return graceful_complete(JobResult(input.translation_number, outcome, "translated"))

    async def _call_vendor(self, input: JobInput) -> str | int:
        timeout = httpx.Timeout(connect=30, read=6.5 * 3600, write=60, pool=30)
        async with httpx.AsyncClient(timeout=timeout) as http:
            response = await http.post(
                config.vendor_base_url() + "/vendor/translations",
                json={
                    # Same reference for every attempt, retry and operator retry of this number.
                    "idempotency_key": "translation-" + input.translation_number,
                    "account": input.account,
                    "submission_number": input.submission_number,
                    "customer_id": input.customer_id,
                    "document_name": input.document_name,
                    "target_language": input.target_language,
                },
            )
        if response.status_code in _PERMANENT_HTTP:
            return response.status_code
        response.raise_for_status()
        return str(response.json()["vendor_job_id"])


# dex:group group-id:translate group-label:"Translate"
# dex:explanation text:"Record that the translation failed so operators can see and retry it."
class RecordFailure(Step[JobInput]):
    def execute(self, context: Context, input: JobInput) -> StepDecision:
        JOB_STATUS.set(context, "failed")
        return force_fail("translation failed")


class TranslationJobFlow(Flow[JobInput]):
    def __init__(self) -> None:
        self.translate = Translate()
        self.record_failure = RecordFailure()

    def get_steps(self) -> StepList[JobInput]:
        return StepList.start_step(self.translate).other_steps(self.record_failure)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(JOB_STATUS, JOB_VENDOR_ID, JOB_REQUEST)


# --------------------------------------------------------------------------- submission

# dex:group group-id:offer group-label:"Offer"
# dex:explanation text:"Offer the document to its account until the account accepts it."
class OfferDocument(Step[SubmissionInput]):
    def __init__(self, deps: Deps) -> None:
        self.deps = deps

    def wait_for(self, context: Context, input: SubmissionInput) -> Wait:
        if input.round == 0:
            return Wait.skip_immediately()
        return Wait.until(Timer.by_duration(timedelta(seconds=input.delay_seconds)))

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: SubmissionInput
    ) -> StepDecision:
        d = self.deps
        account_id = config.account_flow_id(config.account_for_customer(input.document.customer_id))

        def again(delay: int) -> StepDecision:
            return go_to(self.__class__, SubmissionInput(
                input.document, input.hold_run_id, input.round + 1, delay))

        if input.hold_run_id:
            try:
                info = await d.client.describe_flow(account_id)
                if info.run_id == input.hold_run_id and info.status is FlowStatus.RUNNING:
                    return again(config.BUSY_RETRY_SECONDS)
            except FlowNotFoundError:
                pass
        try:
            outcome = await d.client.invoke_rpc(
                d.account_flow.admit_document, account_id, input.document)
        except (FlowNotActiveOrNotFoundError, FlowNotFoundError):
            await self._open_account(account_id)  # closed or never opened: a document opens it
            return again(1)
        except (RpcLockConflictError, FlowClosingError, DexServiceError, RequestTimeoutError):
            return again(config.BUSY_RETRY_SECONDS)
        if outcome == "accepted":
            return graceful_complete(account_id)
        # "full" or "closed": offered again later, automatically
        return again(config.REFUSED_RETRY_SECONDS)

    async def _open_account(self, account_id: str) -> None:
        try:
            await self.deps.client.start_flow(
                self.deps.account_flow, account_id, AccountInput(account_id),
                StartFlowOptions(id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING,
                                 request_id="open-" + uuid4().hex))
        except FlowAlreadyStartedError:
            pass  # somebody else opened it, or the previous run is still closing
        except (DexServiceError, RequestTimeoutError):
            pass  # next round tries again


class SubmissionFlow(Flow[SubmissionInput]):
    def __init__(self, deps: Deps) -> None:
        self.offer = OfferDocument(deps)

    def get_steps(self) -> StepList[SubmissionInput]:
        return StepList.start_step(self.offer)


# --------------------------------------------------------------------------- vendor account

STATE = Attribute("account-state", AccountState)
REQUESTS = Channel("waiting-documents", DocumentRequest)
CLOSE_INTAKE = Channel("close-intake", bool)


# dex:group group-id:account group-label:"Account"
# dex:explanation text:"Start the translation workers of this account and the close listener."
class OpenIntake(Step[AccountInput]):
    def execute(self, context: Context, input: AccountInput) -> StepDecision:
        if STATE.get(context) is None:
            STATE.set(context, AccountState())
        workers = [StepMovement.of(HandleRequest, None)
                   for _ in range(config.MAX_RUNNING_PER_ACCOUNT)]
        return go_to_many(*workers, StepMovement.of(CloseIntake, None))


# dex:group group-id:account group-label:"Account"
# dex:explanation text:"Wait for a close request, then request graceful completion of the account."
class CloseIntake(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(CLOSE_INTAKE.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        return graceful_complete(None)


# dex:group group-id:account group-label:"Account"
# dex:explanation text:"A free worker takes the next waiting document and starts it, or hands it back when intake is closed."
class HandleRequest(Step[None]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE.lock(),))

    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.any_of(REQUESTS.for_one(), graceful_completion_requested())

    def execute(self, context: Context, input: None) -> StepDecision:
        taken = REQUESTS.results(context)
        if not taken:
            return dead_end()  # queue empty and the account is shutting down
        state = STATE.get(context) or AccountState()
        document = taken[0]
        if state.closed:
            STATE.set(context, AccountState(True, max(0, state.waiting - 1), state.running))
            return go_to(ReturnDocument, document)
        STATE.set(context, AccountState(False, max(0, state.waiting - 1), state.running + 1))
        return go_to(StartJob, document)


# dex:group group-id:account group-label:"Account"
# dex:explanation text:"Hand a waiting document back to its submission so it is offered again after this run ended."
class ReturnDocument(Step[DocumentRequest]):
    def __init__(self, deps: Deps) -> None:
        self.deps = deps

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: DocumentRequest
    ) -> StepDecision:
        d = self.deps
        # May raise FlowAlreadyStartedError while the old submission is still finishing: Dex retries.
        await d.client.start_flow(
            d.submission_flow, input.submission_number,
            SubmissionInput(input, hold_run_id=context.run_id),
            StartFlowOptions(id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING,
                             request_id=f"return-{input.submission_number}-{context.run_id}",
                             ignore_already_started=True))
        return go_to(HandleRequest, None)


# dex:group group-id:job group-label:"Translation job"
# dex:explanation text:"Start the document's own translation job under its translation number."
class StartJob(Step[DocumentRequest]):
    def __init__(self, deps: Deps) -> None:
        self.deps = deps

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: DocumentRequest
    ) -> StepDecision:
        d = self.deps
        number = config.translation_number(input.submission_number)
        job = JobInput(number, input.submission_number, context.flow_id, input.customer_id,
                       input.document_name, input.target_language)
        try:
            run_id = await d.client.start_flow(
                d.job_flow, number, job,
                StartFlowOptions(request_id="start-" + number, ignore_already_started=True)
                .with_attribute(JOB_STATUS, "translating").with_attribute(JOB_REQUEST, job))
        except FlowAlreadyStartedError:
            run_id = (await d.client.describe_flow(number)).run_id  # claimed: same translation number
        return go_to(WatchJob, WatchInput(number, run_id))


# dex:group group-id:job group-label:"Translation job"
# dex:explanation text:"Check the job's run status until its run has closed."
class WatchJob(Step[WatchInput]):
    def __init__(self, deps: Deps) -> None:
        self.deps = deps

    def wait_for(self, context: Context, input: WatchInput) -> Wait:
        return Wait.until(Timer.by_duration(timedelta(seconds=config.JOB_POLL_SECONDS)))

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: WatchInput
    ) -> StepDecision:
        try:
            info = await self.deps.client.describe_flow(input.translation_number)
        except FlowNotFoundError:
            return go_to(ReleaseSlot, None)
        # The claimed run is judged by its status; a different run under the same number is an
        # operator retry of this translation and keeps the slot until it closes too.
        if info.status is not FlowStatus.RUNNING:
            return go_to(ReleaseSlot, None)
        return go_to(WatchJob, WatchInput(input.translation_number, info.run_id, input.round + 1))


# dex:group group-id:account group-label:"Account"
# dex:explanation text:"Free the translation slot of a finished job and return to taking documents."
class ReleaseSlot(Step[None]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE.lock(),))

    def execute(self, context: Context, input: None) -> StepDecision:
        state = STATE.get(context) or AccountState()
        STATE.set(context, AccountState(state.closed, state.waiting, max(0, state.running - 1)))
        return go_to(HandleRequest, None)


class VendorAccountFlow(Flow[AccountInput]):
    def __init__(self, deps: Deps) -> None:
        self.open_intake = OpenIntake()
        self.close_intake_step = CloseIntake()
        self.handle_request = HandleRequest()
        self.return_document = ReturnDocument(deps)
        self.start_job = StartJob(deps)
        self.watch_job = WatchJob(deps)
        self.release_slot = ReleaseSlot()

    def get_steps(self) -> StepList[AccountInput]:
        return StepList.start_step(self.open_intake).other_steps(
            self.close_intake_step, self.handle_request, self.return_document,
            self.start_job, self.watch_job, self.release_slot)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATE, REQUESTS, CLOSE_INTAKE)

    # Admission: refuses when the waiting list is full or the intake is closed; never blocks.
    @rpc(timeout=timedelta(seconds=10), lock_attributes=(STATE.lock(),))
    def admit_document(self, context: Context, document: DocumentRequest) -> RPCResult[str]:
        state = STATE.get(context) or AccountState()
        if state.closed:
            return RPCResult("closed")
        if state.waiting >= config.MAX_WAITING_PER_ACCOUNT:
            return RPCResult("full")
        REQUESTS.publish(context, document)
        STATE.set(context, AccountState(False, state.waiting + 1, state.running))
        return RPCResult("accepted")

    @rpc(timeout=timedelta(seconds=10), lock_attributes=(STATE.lock(),))
    def close_account_intake(self, context: Context) -> RPCResult[str]:
        state = STATE.get(context) or AccountState()
        if state.closed:
            return RPCResult("already-closing")
        STATE.set(context, AccountState(True, state.waiting, state.running))
        CLOSE_INTAKE.publish(context, True)
        return RPCResult("closing")
