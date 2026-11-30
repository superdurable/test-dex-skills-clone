"""One translation job. Flow ID = the customer's submission number.

Offer to the vendor account -> wait for a translation slot -> call the vendor.
"""
from __future__ import annotations

import asyncio
from datetime import timedelta

import httpx
from dex import (
    AsyncContext, Attribute, Channel, Context, FlowAlreadyStartedError, Flow, FlowNotFoundError,
    FlowNotActiveOrNotFoundError, FlowClosingError, FlowStatus, IdReusePolicy,
    PersistenceSchema, RetryPolicy, RPCResult, RpcLockConflictError, StartFlowOptions,
    Step, StepDecision, StepList, StepOptions, Timer, Wait, dead_end, force_fail, go_to,
    graceful_complete, rpc,
)

from . import config
from .models import (AccountStart, AdmitReply, QueueEntry, TranslationRequest, TranslationResult)
from .services import Services, VendorRejected

REQUEST = Attribute("request", TranslationRequest)
STATE = Attribute("state", str)  # queued | granted | translating | translated | failed
VENDOR_JOB_ID = Attribute("vendor-job-id", str)
ERROR = Attribute("error", str)
OFFER_ROUND = Attribute("offer-round", int)
ADMITTED_ACCOUNT_RUN = Attribute("admitted-account-run", str)

GRANT = Channel("grant", str)       # published by the account when a slot is free
REQUEUE = Channel("requeue", str)   # published by the account when it hands the document back


# dex:group group-id:offer group-label:"Offer to account"
# dex:explanation text:"Offer the document to its vendor account; the account may refuse (full or closing)."
class OfferToAccount(Step[TranslationRequest]):
    def __init__(self, services: Services) -> None:
        self.s = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_retry=RetryPolicy(total_duration=timedelta(days=30)))

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: TranslationRequest
    ) -> StepDecision:
        entry = QueueEntry(input.submission_number, context.run_id)
        round_ = OFFER_ROUND.get(context)
        reply = await offer_to_account(
            self.s, input.account, entry, request_id=f"admit:{context.run_id}:{round_}"
        )
        if reply.accepted:
            ADMITTED_ACCOUNT_RUN.set(context, reply.account_run_id)
            return go_to(AwaitGrant, input)
        OFFER_ROUND.set(context, round_ + 1)
        return go_to(RetryOfferLater, input)


# dex:group group-id:offer group-label:"Offer to account"
# dex:explanation text:"Wait a while after a refusal, then offer the document again."
class RetryOfferLater(Step[TranslationRequest]):
    def wait_for(self, context: Context, input: TranslationRequest) -> Wait:
        return Wait.until(Timer.by_duration(timedelta(seconds=config.OFFER_RETRY_SECONDS)))

    def execute(self, context: Context, input: TranslationRequest) -> StepDecision:
        return go_to(OfferToAccount, input)


# dex:group group-id:queue group-label:"Waiting for a slot"
# dex:explanation text:"Wait until the account grants a translation slot, hands the document back, or needs a check."
class AwaitGrant(Step[TranslationRequest]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE.lock(),))

    def wait_for(self, context: Context, input: TranslationRequest) -> Wait:
        return Wait.any_of(
            GRANT.for_one(),
            REQUEUE.for_one(),
            Timer.by_duration(timedelta(seconds=config.QUEUE_CHECK_SECONDS)),
        )

    def execute(self, context: Context, input: TranslationRequest) -> StepDecision:
        if GRANT.results(context):
            STATE.set(context, "translating")
            return go_to(Translate, input)
        if REQUEUE.results(context):
            return go_to(OfferToAccount, input)
        return go_to(CheckAccountStillHoldsUs, input)


# dex:group group-id:queue group-label:"Waiting for a slot"
# dex:explanation text:"Check that the account run that queued this document is still alive."
class CheckAccountStillHoldsUs(Step[TranslationRequest]):
    def __init__(self, services: Services) -> None:
        self.s = services

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: TranslationRequest
    ) -> StepDecision:
        account_run = ADMITTED_ACCOUNT_RUN.get(context)
        try:
            info = await self.s.client.describe_flow(input.account, run_id=account_run)
            alive = info.status is FlowStatus.RUNNING
        except FlowNotFoundError:
            alive = False
        if alive:
            return go_to(AwaitGrant, input)
        return go_to(ReclaimIfQueued, input)


# dex:group group-id:queue group-label:"Waiting for a slot"
# dex:explanation text:"The account run is gone: queue a re-offer unless the slot was just granted."
class ReclaimIfQueued(Step[TranslationRequest]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE.lock(),))

    def execute(self, context: Context, input: TranslationRequest) -> StepDecision:
        if STATE.get(context) == "queued":
            REQUEUE.publish(context, "account-gone")
        return go_to(AwaitGrant, input)


# dex:group group-id:translate group-label:"Translate"
# dex:explanation text:"Call the vendor under the stable submission number; the call can take hours."
class Translate(Step[TranslationRequest]):
    def __init__(self, services: Services) -> None:
        self.s = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=config.TRANSLATE_METHOD_TIMEOUT_SECONDS),
            heartbeat_timeout=timedelta(minutes=3),
            execute_retry=RetryPolicy(
                initial_interval=timedelta(seconds=5),
                maximum_interval=timedelta(minutes=5),
                total_duration=timedelta(seconds=config.TRANSLATE_RETRY_TOTAL_SECONDS),
            ),
        ).on_execute_failure_proceed_to(RecordFailure)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: TranslationRequest
    ) -> StepDecision:
        assert self.s.vendor is not None
        call = asyncio.create_task(self.s.vendor.translate(
            idempotency_key=input.submission_number,  # same document = same translation, across retries and runs
            account=input.account,
            submission_number=input.submission_number,
            customer_id=input.customer_id,
            document_name=input.document_name,
            target_language=input.target_language,
        ))
        beats = 0
        try:
            while True:
                done, _ = await asyncio.wait({call}, timeout=30)
                if done:
                    break
                if context.is_cancellation_requested():
                    raise asyncio.CancelledError()
                beats += 1
                await context.heartbeat(beats)
            try:
                body = call.result()
            except VendorRejected as error:
                STATE.set(context, "failed")
                ERROR.set(context, str(error))
                return force_fail(f"vendor rejected the document: {error}")
        finally:
            if not call.done():
                call.cancel()
        VENDOR_JOB_ID.set(context, body["vendor_job_id"])
        STATE.set(context, "translated")
        return graceful_complete(
            TranslationResult(input.submission_number, body["vendor_job_id"], body.get("status", "translated"))
        )


# dex:group group-id:translate group-label:"Translate"
# dex:explanation text:"The vendor call kept failing; mark the job failed so an operator can retry it."
class RecordFailure(Step[TranslationRequest]):
    def execute(self, context: Context, input: TranslationRequest) -> StepDecision:
        detail = context.recovery_error.detail if context.recovery_error is not None else "translation failed"
        STATE.set(context, "failed")
        ERROR.set(context, detail)
        return force_fail(detail)


class TranslationJobFlow(Flow[TranslationRequest]):
    def __init__(self, services: Services) -> None:
        self.s = services
        self.offer = OfferToAccount(services)
        self.retry_offer = RetryOfferLater()
        self.await_grant = AwaitGrant()
        self.check_account = CheckAccountStillHoldsUs(services)
        self.reclaim = ReclaimIfQueued()
        self.translate = Translate(services)
        self.record_failure = RecordFailure()

    def get_steps(self) -> StepList[TranslationRequest]:
        return StepList.start_step(self.offer).other_steps(
            self.retry_offer, self.await_grant, self.check_account, self.reclaim,
            self.translate, self.record_failure,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            REQUEST, STATE, VENDOR_JOB_ID, ERROR, OFFER_ROUND, ADMITTED_ACCOUNT_RUN, GRANT, REQUEUE,
        )

    @rpc(timeout=timedelta(seconds=30), lock_wait=timedelta(seconds=15), lock_attributes=[STATE.lock()])
    def grant_slot(self, context: Context) -> RPCResult[bool]:
        """Called by the account: a translation slot is yours. False when this run no longer wants it."""
        if STATE.get(context) != "queued":
            return RPCResult(False)
        STATE.set(context, "granted")
        GRANT.publish(context, "granted")
        return RPCResult(True)

    @rpc(timeout=timedelta(seconds=30), lock_wait=timedelta(seconds=15), lock_attributes=[STATE.lock()])
    def return_to_submitter(self, context: Context) -> RPCResult[bool]:
        """Called by an account that is closing: offer this document again later."""
        if STATE.get(context) != "queued":
            return RPCResult(False)
        REQUEUE.publish(context, "account-closing")
        return RPCResult(True)


def start_options(request: TranslationRequest, request_id: str) -> StartFlowOptions:
    return (
        StartFlowOptions(
            id_reuse_policy=IdReusePolicy.ALLOW_IF_PREVIOUS_FAILED,
            request_id=request_id,
        )
        .with_attribute(REQUEST, request)
        .with_attribute(STATE, "queued")
    )


async def offer_to_account(s: Services, account: str, entry: QueueEntry, request_id: str) -> AdmitReply:
    """Open the account if it is shut down, then ask it to admit the document."""
    try:
        # A fresh request id each time: an old closed account run must not satisfy this start.
        try:
            await s.client.start_flow(
                s.account_flow, account, AccountStart(account),
                StartFlowOptions(id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING),
            )
        except FlowAlreadyStartedError:
            pass  # the account is open (or another offer just opened it)
        from .account_flow import admit_options
        return await s.client.invoke_rpc(
            s.account_flow.admit, account, entry, options=admit_options(request_id)
        )
    except (FlowNotActiveOrNotFoundError, FlowClosingError):
        return AdmitReply(False, "closing")  # run closed between start and admit
    except RpcLockConflictError:
        return AdmitReply(False, "busy")
