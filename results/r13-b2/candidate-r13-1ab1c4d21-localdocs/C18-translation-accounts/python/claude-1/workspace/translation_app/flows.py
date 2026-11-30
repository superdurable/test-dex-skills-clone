"""Dex flows: TranslationJobFlow, VendorAccountFlow, SubmissionFlow."""
import asyncio
from dataclasses import replace
from datetime import timedelta

import aiohttp

from dex import (
    AsyncClient, AsyncContext, Attribute, Channel, Context, Flow, FlowAlreadyStartedError,
    FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowStatus,
    IdReusePolicy, PersistenceSchema, RPCInvokeOptions, RPCResult, RpcLockConflictError,
    RetryPolicy, StartFlowOptions, Step, StepDecision, StepList, StepMovement, StepOptions,
    Timer, Wait, dead_end, force_fail, go_to, go_to_many, graceful_complete,
    graceful_completion_requested, is_graceful_completion_condition_completed, rpc,
)

from . import config
from .models import (
    AccountStart, Admission, Document, SubmissionInput, SubmitReply, TranslationResult,
)


class Runtime:
    """Process wiring shared by Steps (set once by the composition module)."""
    client: AsyncClient
    job_flow: "TranslationJobFlow"
    account_flow: "VendorAccountFlow"
    submission_flow: "SubmissionFlow"


RT = Runtime()
_UNAVAILABLE = (FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowClosingError, RpcLockConflictError)

# ---------------------------------------------------------------- translation job

JOB_DOC = Attribute("job-document", Document)
JOB_STATUS = Attribute("job-status", str)
JOB_VENDOR_ID = Attribute("job-vendor-job-id", str)


# dex:group group-id:translate group-label:"Translate"
# dex:explanation text:"Call the vendor once per document; the vendor deduplicates by the translation number."
class Translate(Step[Document]):
    def get_step_options(self) -> StepOptions:
        # The vendor answers within 6 hours: allow 7h per attempt and heartbeat while waiting.
        return StepOptions(
            execute_method_timeout=timedelta(hours=7),
            heartbeat_timeout=timedelta(minutes=2),
            execute_retry=RetryPolicy(total_duration=timedelta(days=30)),
        ).on_execute_failure_proceed_to(RecordTranslationFailure)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: Document
    ) -> StepDecision:
        JOB_STATUS.set(context, "translating")
        body = {
            "idempotency_key": input.number,
            "account": config.account_name(input.account_index),
            "submission_number": input.number,
            "customer_id": input.customer_id,
            "document_name": input.document_name,
            "target_language": input.target_language,
        }
        task = asyncio.create_task(self._call(body))
        try:
            while True:
                done, _ = await asyncio.wait({task}, timeout=30)
                if done:
                    break
                await context.heartbeat()
            status, payload = task.result()
        finally:
            if not task.done():
                task.cancel()
        if 400 <= status < 500 and status != 429:   # permanent: do not burn retries
            message = f"vendor rejected: {status} {payload}"
            JOB_STATUS.set(context, "failed")
            return force_fail(message)
        if status != 200:
            raise RuntimeError(f"vendor error {status}: {payload}")
        JOB_VENDOR_ID.set(context, str(payload.get("vendor_job_id", "")))
        JOB_STATUS.set(context, "translated")
        return graceful_complete(
            TranslationResult(str(payload.get("vendor_job_id", "")), str(payload.get("status", "")))
        )

    @staticmethod
    async def _call(body: dict) -> tuple[int, object]:
        timeout = aiohttp.ClientTimeout(total=6.5 * 3600)
        async with aiohttp.ClientSession(timeout=timeout) as session:
            async with session.post(f"{config.VENDOR_URL}/vendor/translations", json=body) as resp:
                try:
                    data = await resp.json()
                except Exception:
                    data = await resp.text()
                return resp.status, data


# dex:group group-id:translate group-label:"Translate"
# dex:explanation text:"Record that the translation failed after all retries."
class RecordTranslationFailure(Step[Document]):
    def execute(self, context: Context, input: Document) -> StepDecision:
        err = context.recovery_error
        JOB_STATUS.set(context, "failed")
        return force_fail(err.detail if err is not None else "translation failed")


class TranslationJobFlow(Flow[Document]):
    """One document translation. Flow ID is the translation number."""

    def __init__(self) -> None:
        self.translate = Translate()
        self.record_failure = RecordTranslationFailure()

    def get_steps(self) -> StepList[Document]:
        return StepList.start_step(self.translate).other_steps(self.record_failure)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(JOB_DOC, JOB_STATUS, JOB_VENDOR_ID)


# ---------------------------------------------------------------- vendor account

ADMISSION = Attribute("admission", Admission)
REQUESTS = Channel("waiting-documents", Document)
CLOSE = Channel("close-requests", type(None))


def _state(context: Context) -> Admission:
    return ADMISSION.get(context) or Admission()


# dex:group group-id:intake group-label:"Intake"
# dex:explanation text:"Open the account's intake: queue the first document and start the worker slots."
class OpenIntake(Step[AccountStart]):
    def execute(self, context: Context, input: AccountStart) -> StepDecision:
        for doc in input.first:
            REQUESTS.publish(context, doc)
        slots = [StepMovement.of(HandleRequest, None) for _ in range(config.MAX_RUNNING)]
        return go_to_many(*slots, StepMovement.of(CloseIntake, None))


# dex:group group-id:intake group-label:"Intake"
# dex:explanation text:"Wait for a close request, then request graceful completion of the account."
class CloseIntake(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(CLOSE.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        return graceful_complete(None)


# dex:group group-id:slot group-label:"Worker slot"
# dex:explanation text:"One of 25 slots takes a waiting document and starts it, or returns it when intake is closed."
class HandleRequest(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.any_of(REQUESTS.for_one(), graceful_completion_requested())

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(ADMISSION.lock(),))

    def execute(self, context: Context, input: None) -> StepDecision:
        msgs = REQUESTS.results(context)
        if not msgs:
            if is_graceful_completion_condition_completed(context):
                return dead_end()
            return go_to(HandleRequest, None)
        doc = msgs[0]
        st = _state(context)
        if st.closed:  # no new translation starts after a close: hand the document back
            ADMISSION.set(context, replace(st, waiting=max(0, st.waiting - 1)))
            return go_to(ReturnDocument, doc)
        ADMISSION.set(context, replace(st, waiting=max(0, st.waiting - 1), active=st.active + 1))
        return go_to(StartTranslation, doc)


# dex:group group-id:slot group-label:"Worker slot"
# dex:explanation text:"Start the translation job under its translation number."
class StartTranslation(Step[Document]):
    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: Document
    ) -> StepDecision:
        options = StartFlowOptions(
            id_reuse_policy=IdReusePolicy.ALLOW_IF_PREVIOUS_FAILED,
            request_id=f"{input.number}:{input.generation}",
            ignore_already_started=True,
        ).with_attribute(JOB_DOC, input).with_attribute(JOB_STATUS, "queued")
        try:
            await RT.client.start_flow(RT.job_flow, input.number, input, options)
        except FlowAlreadyStartedError:
            pass  # already translated (duplicate offer): just release the slot below
        return go_to(AwaitTranslation, input)


# dex:group group-id:slot group-label:"Worker slot"
# dex:explanation text:"Poll with a durable Timer until the job has closed, holding the slot meanwhile."
class AwaitTranslation(Step[Document]):
    def wait_for(self, context: Context, input: Document) -> Wait:
        return Wait.until(Timer.by_duration(timedelta(seconds=config.POLL_SECONDS)))

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: Document
    ) -> StepDecision:
        try:
            info = await RT.client.describe_flow(input.number)
        except (FlowNotFoundError, FlowNotActiveOrNotFoundError):
            return go_to(ReleaseSlot, input)
        if info.status == FlowStatus.RUNNING:
            return go_to(AwaitTranslation, input)
        return go_to(ReleaseSlot, input)


# dex:group group-id:slot group-label:"Worker slot"
# dex:explanation text:"Free the slot and take the next waiting document."
class ReleaseSlot(Step[Document]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(ADMISSION.lock(),))

    def execute(self, context: Context, input: Document) -> StepDecision:
        st = _state(context)
        ADMISSION.set(context, replace(st, active=max(0, st.active - 1)))
        return go_to(HandleRequest, None)


# dex:group group-id:intake group-label:"Intake"
# dex:explanation text:"Offer a document of a closed intake again later, through its submission."
class ReturnDocument(Step[Document]):
    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: Document
    ) -> StepDecision:
        again = replace(input, generation=input.generation + "r")
        try:
            await RT.client.start_flow(
                RT.submission_flow, config.submission_flow_id(input.number),
                SubmissionInput(again, 0, config.REOFFER_HOLD_SECONDS),
                StartFlowOptions(
                    id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING,
                    request_id=f"return-{input.number}-{input.generation}",
                    ignore_already_started=True,
                ),
            )
        except FlowAlreadyStartedError:
            pass  # a submission of this document is already running
        return dead_end()


class VendorAccountFlow(Flow[AccountStart]):
    """One run per account intake. Flow ID is vendor-account-<n>."""

    def __init__(self) -> None:
        self.open_intake = OpenIntake()
        self.close_intake_step = CloseIntake()
        self.handle = HandleRequest()
        self.start_translation = StartTranslation()
        self.await_translation = AwaitTranslation()
        self.release = ReleaseSlot()
        self.return_document = ReturnDocument()

    def get_steps(self) -> StepList[AccountStart]:
        return StepList.start_step(self.open_intake).other_steps(
            self.close_intake_step, self.handle, self.start_translation,
            self.await_translation, self.release, self.return_document,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(ADMISSION, REQUESTS, CLOSE)

    @rpc(lock_attributes=[ADMISSION.lock()])
    def submit_document(self, context: Context, doc: Document) -> RPCResult[SubmitReply]:
        st = _state(context)
        if st.closed:
            return RPCResult(SubmitReply(False, "closed"))
        if st.waiting >= config.MAX_WAITING:
            return RPCResult(SubmitReply(False, "full"))
        REQUESTS.publish(context, doc)
        ADMISSION.set(context, replace(st, waiting=st.waiting + 1))
        return RPCResult(SubmitReply(True))

    @rpc(lock_attributes=[ADMISSION.lock()])
    def close_intake(self, context: Context) -> RPCResult[bool]:
        st = _state(context)
        if st.closed:
            return RPCResult(False)
        ADMISSION.set(context, replace(st, closed=True))
        CLOSE.publish(context, None)
        return RPCResult(True)

    @rpc(lock_attributes=[ADMISSION.lock()], load_channels=[REQUESTS])
    def cancel_waiting(self, context: Context, number: str) -> RPCResult[bool]:
        for msg in REQUESTS.pending_messages(context):
            if msg.value.number == number:
                REQUESTS.delete(context, msg.message_id)
                st = _state(context)
                ADMISSION.set(context, replace(st, waiting=max(0, st.waiting - 1)))
                return RPCResult(True)
        return RPCResult(False)


# ---------------------------------------------------------------- submission

# dex:group group-id:offer group-label:"Offer"
# dex:explanation text:"Offer the document to its account until the account accepts it; open the account if it is shut down."
class OfferDocument(Step[SubmissionInput]):
    def wait_for(self, context: Context, input: SubmissionInput) -> Wait:
        if input.delay_seconds <= 0:
            return Wait.skip_immediately()
        return Wait.until(Timer.by_duration(timedelta(seconds=input.delay_seconds)))

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_retry=RetryPolicy(total_duration=timedelta(days=3650)))

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: SubmissionInput
    ) -> StepDecision:
        doc = input.doc
        tag = f"{doc.number}-{doc.generation}-{input.round}"
        account_id = config.account_flow_id(doc.account_index)
        # A refused or unavailable offer is a normal loop; an unknown outcome raises so that
        # the Step retries with the same request ID (the account replays its recorded reply).
        try:
            reply = await RT.client.invoke_rpc(
                RT.account_flow.submit_document, account_id, doc,
                options=RPCInvokeOptions(request_id=f"offer-{tag}"),
            )
            if reply.accepted:
                return graceful_complete(account_id)
            return go_to(OfferDocument, SubmissionInput(doc, input.round + 1, config.RETRY_SECONDS))
        except _UNAVAILABLE:
            pass
        # The account is shut down (or not yet opened): a document sent now opens it again.
        try:
            await RT.client.start_flow(
                RT.account_flow, account_id, AccountStart(doc.account_index, [doc]),
                StartFlowOptions(
                    id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING,
                    request_id=f"open-{tag}",
                    ignore_already_started=True,
                ).with_attribute(ADMISSION, Admission(False, 1, 0)),
            )
            return graceful_complete(account_id)
        except FlowAlreadyStartedError:
            # Still running (closing or racing opener): offer again shortly.
            return go_to(OfferDocument, SubmissionInput(doc, input.round + 1, config.RETRY_SECONDS))


class SubmissionFlow(Flow[SubmissionInput]):
    """Durably holds a submitted document until its account has accepted it."""

    def __init__(self) -> None:
        self.offer = OfferDocument()

    def get_steps(self) -> StepList[SubmissionInput]:
        return StepList.start_step(self.offer)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of()
