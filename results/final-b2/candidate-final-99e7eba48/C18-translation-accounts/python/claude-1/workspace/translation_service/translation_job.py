"""One document translation, tracked by its own translation number (the Flow ID)."""

from __future__ import annotations

import asyncio
from datetime import timedelta
from typing import Any

from dex import (
    AsyncContext,
    Attribute,
    Channel,
    Context,
    Flow,
    FlowAlreadyStartedError,
    FlowNotActiveOrNotFoundError,
    IdReusePolicy,
    PersistenceSchema,
    RPCResult,
    RetryPolicy,
    Step,
    StepDecision,
    StepList,
    StepOptions,
    StartFlowOptions,
    Timer,
    Wait,
    dead_end,
    force_fail,
    go_to,
    graceful_complete,
    rpc,
)

from .clients import ClientHolder, invoke_rpc_retrying_lock_conflicts
from .models import (
    DECISION_START,
    REOFFER_DELAY,
    AccountLimits,
    AccountPolicy,
    AccountRef,
    DocumentAtAccount,
    JobStatus,
    OfferOutcome,
    TranslationOutcome,
    TranslationRequest,
    TranslationResult,
    account_id_for_customer,
)
from .vendor import VendorService
from .vendor_account import LIMITS

JOB_STATUS = Attribute("job-status", str)
JOB_ACCOUNT = Attribute("job-account", str)
JOB_RESULT = Attribute("job-result", TranslationResult)
ACCOUNT_DECISION = Channel("account-decision", str)

_OFFER_ATTEMPTS = 3
_POLL_INTERVAL_SECONDS = 30  # attempt-local pacing of vendor polls, not a business delay
_TRANSLATE_TIMEOUT = timedelta(hours=8)


# dex:group group-id:admission group-label:"Admission"
# dex:explanation text:"Offer the document to its customer's vendor account; refused documents are offered again later."
class OfferDocumentToAccount(Step[TranslationRequest]):
    def __init__(self, clients: ClientHolder, policy: AccountPolicy, account_flow: Any) -> None:
        self._clients = clients
        self._policy = policy
        self._account_flow = account_flow

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=2),
            execute_retry=RetryPolicy(
                maximum_attempts=1_000_000, total_duration=timedelta(days=3650)
            ),
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: TranslationRequest
    ) -> StepDecision:
        account_id = account_id_for_customer(input.customer_id, self._policy.account_count)
        JOB_ACCOUNT.set(context, account_id)
        JOB_STATUS.set(context, JobStatus.OFFERING.value)
        client = self._clients.get()
        limits = AccountLimits(self._policy.max_running, self._policy.max_waiting)

        outcome = OfferOutcome.CLOSING
        for _ in range(_OFFER_ATTEMPTS):
            # Start first: opens the account when it is closed, no-op while it runs.
            try:
                await client.start_flow(
                    self._account_flow,
                    account_id,
                    AccountRef(account_id),
                    StartFlowOptions(
                        id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING
                    ).with_attribute(LIMITS, limits),
                )
            except FlowAlreadyStartedError:
                pass
            try:
                outcome = await invoke_rpc_retrying_lock_conflicts(
                    client, self._account_flow.offer_document, account_id, context.flow_id
                )
                break
            except FlowNotActiveOrNotFoundError:
                continue  # the account closed between start and offer: open it again

        if outcome is OfferOutcome.ACCEPTED:
            JOB_STATUS.set(context, JobStatus.WAITING.value)
            return go_to(AwaitStartPermission, DocumentAtAccount(account_id, input))
        # Refused (full or closing), or the account kept closing: never dropped, offered again later.
        return go_to(WaitBeforeNextOffer, input)


# dex:group group-id:admission group-label:"Admission"
# dex:explanation text:"Wait a fixed delay before the document is offered to its account again."
class WaitBeforeNextOffer(Step[TranslationRequest]):
    def wait_for(self, context: Context, input: TranslationRequest) -> Wait:
        return Wait.until(Timer.by_duration(REOFFER_DELAY))

    def execute(self, context: Context, input: TranslationRequest) -> StepDecision:
        return go_to(OfferDocumentToAccount, input)


# dex:group group-id:admission group-label:"Admission"
# dex:explanation text:"Wait in the account's waiting list until the account allows this document to start."
class AwaitStartPermission(Step[DocumentAtAccount]):
    def wait_for(self, context: Context, input: DocumentAtAccount) -> Wait:
        return Wait.until(ACCOUNT_DECISION.for_one())

    def execute(self, context: Context, input: DocumentAtAccount) -> StepDecision:
        if ACCOUNT_DECISION.results(context)[0] == DECISION_START:
            # Written here: Attributes commit with the Step result, and the translation
            # Step below runs for hours.
            JOB_STATUS.set(context, JobStatus.TRANSLATING.value)
            return go_to(TranslateDocument, input)
        # The account closed its intake and handed the document back.
        JOB_STATUS.set(context, JobStatus.OFFERING.value)
        return go_to(WaitBeforeNextOffer, input.request)


# dex:group group-id:translation group-label:"Translation"
# dex:explanation text:"Submit the document to the vendor and poll until the translation is ready."
class TranslateDocument(Step[DocumentAtAccount]):
    def __init__(self, vendor: VendorService) -> None:
        self._vendor = vendor

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=_TRANSLATE_TIMEOUT,
            heartbeat_timeout=timedelta(minutes=5),
            execute_retry=RetryPolicy(
                maximum_attempts=3, total_duration=3 * _TRANSLATE_TIMEOUT + timedelta(hours=1)
            ),
        ).on_execute_failure_proceed_to(RecordTranslationFailure)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: DocumentAtAccount
    ) -> StepDecision:
        # Idempotent at the vendor: keyed by the translation number.
        ticket = await self._vendor.submit_translation(
            input.account_id, context.flow_id, input.request
        )
        polls = 0
        while True:
            if context.is_cancellation_requested():
                return dead_end()
            progress = await self._vendor.get_translation_progress(input.account_id, ticket)
            if progress.done:
                result = TranslationResult(True, translated_text=progress.translated_text)
                return go_to(ReleaseVendorSlot, TranslationOutcome(input.account_id, result))
            polls += 1
            await context.heartbeat(polls)
            await asyncio.sleep(_POLL_INTERVAL_SECONDS)


# dex:group group-id:translation group-label:"Translation"
# dex:explanation text:"Record that the vendor translation failed for good, then free the account slot."
class RecordTranslationFailure(Step[DocumentAtAccount]):
    def execute(self, context: Context, input: DocumentAtAccount) -> StepDecision:
        failure = context.recovery_error
        detail = failure.detail if failure is not None else "translation failed"
        result = TranslationResult(False, detail=detail)
        return go_to(ReleaseVendorSlot, TranslationOutcome(input.account_id, result))


# dex:group group-id:finish group-label:"Finish"
# dex:explanation text:"Free the running slot at the account and close the job with its result."
class ReleaseVendorSlot(Step[TranslationOutcome]):
    def __init__(self, clients: ClientHolder, account_flow: Any) -> None:
        self._clients = clients
        self._account_flow = account_flow

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=2),
            execute_retry=RetryPolicy(maximum_attempts=10, total_duration=timedelta(hours=1)),
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: TranslationOutcome
    ) -> StepDecision:
        try:
            await invoke_rpc_retrying_lock_conflicts(
                self._clients.get(),
                self._account_flow.record_document_finished,
                input.account_id,
                context.flow_id,
            )
        except FlowNotActiveOrNotFoundError:
            pass  # account already closed: nothing holds a slot for this document
        JOB_RESULT.set(context, input.result)
        if input.result.succeeded:
            JOB_STATUS.set(context, JobStatus.DONE.value)
            return graceful_complete(input.result)
        JOB_STATUS.set(context, JobStatus.FAILED.value)
        return force_fail(input.result.detail)


class TranslationJobFlow(Flow[TranslationRequest]):
    """Flow ID = translation number."""

    def __init__(
        self,
        clients: ClientHolder,
        policy: AccountPolicy,
        vendor: VendorService,
        account_flow: Any,
    ) -> None:
        self.offer_document_to_account = OfferDocumentToAccount(clients, policy, account_flow)
        self.wait_before_next_offer = WaitBeforeNextOffer()
        self.await_start_permission = AwaitStartPermission()
        self.translate_document = TranslateDocument(vendor)
        self.record_translation_failure = RecordTranslationFailure()
        self.release_vendor_slot = ReleaseVendorSlot(clients, account_flow)

    def get_steps(self) -> StepList[TranslationRequest]:
        return StepList.start_step(self.offer_document_to_account).other_steps(
            self.wait_before_next_offer,
            self.await_start_permission,
            self.translate_document,
            self.record_translation_failure,
            self.release_vendor_slot,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(JOB_STATUS, JOB_ACCOUNT, JOB_RESULT, ACCOUNT_DECISION)

    @rpc(timeout=timedelta(seconds=10))
    def receive_account_decision(self, context: Context, decision: str) -> RPCResult[bool]:
        """The account tells the job to start, or hands it back."""
        ACCOUNT_DECISION.publish(context, decision)
        return RPCResult(True)
