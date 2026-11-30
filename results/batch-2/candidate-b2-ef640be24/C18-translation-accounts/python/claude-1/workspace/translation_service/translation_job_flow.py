"""One document translation: a tracked job whose Flow ID is the translation number."""

import asyncio
from datetime import timedelta

from dex import (
    AsyncContext,
    Attribute,
    Context,
    Flow,
    FlowNotActiveOrNotFoundError,
    FlowNotFoundError,
    PersistenceSchema,
    RetryPolicy,
    Step,
    StepDecision,
    StepList,
    StepOptions,
    force_fail,
    go_to,
    graceful_complete,
)

from translation_service.gateway import Gateway
from translation_service.models import (
    TranslationOutcome,
    TranslationRequest,
    account_flow_id,
)
from translation_service.vendor import VendorService, VendorState

VENDOR_CALL_TIMEOUT = timedelta(minutes=2)
VENDOR_TRANSLATION_TIMEOUT = timedelta(hours=24)
VENDOR_HEARTBEAT_TIMEOUT = timedelta(minutes=2)
VENDOR_POLL_INTERVAL = timedelta(seconds=30)

JOB_STATUS = Attribute("job-status", str)
VENDOR_JOB_ID = Attribute("vendor-job-id", str)
TRANSLATED_DOCUMENT_REF = Attribute("translated-document-ref", str)
FAILURE_DETAIL = Attribute("failure-detail", str)


# dex:group group-id:finish group-label:"Finish"
# dex:explanation text:"Record the failure so the account slot is still released."
class MarkTranslationFailed(Step[TranslationRequest]):
    def execute(self, context: Context, input: TranslationRequest) -> StepDecision:
        failure = context.recovery_error
        FAILURE_DETAIL.set(context, failure.detail if failure is not None else "unknown failure")
        JOB_STATUS.set(context, "failed")
        return go_to(ReleaseAccountSlot, input)


# dex:group group-id:finish group-label:"Finish"
# dex:explanation text:"Tell the vendor account this translation no longer occupies a slot."
class ReleaseAccountSlot(Step[TranslationRequest]):
    def __init__(self, gateway: Gateway) -> None:
        self._gateway = gateway

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=VENDOR_CALL_TIMEOUT,
            execute_retry=RetryPolicy(maximum_attempts=10),
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: TranslationRequest
    ) -> StepDecision:
        account = self._gateway.account_flow
        if account is None:
            raise RuntimeError("Gateway used before the Flows were attached")
        try:
            await self._gateway.client.invoke_rpc(
                account.report_translation_finished,  # type: ignore[attr-defined]
                account_flow_id(input.account_id),
                input.translation_id,
            )
        except (FlowNotActiveOrNotFoundError, FlowNotFoundError):
            # The account's own reconciliation frees the slot of a closed account.
            pass
        if JOB_STATUS.get(context) == "failed":
            return force_fail(FAILURE_DETAIL.get(context) or "translation failed")
        return graceful_complete(
            TranslationOutcome(input.translation_id, TRANSLATED_DOCUMENT_REF.get(context) or "")
        )


# dex:group group-id:vendor group-label:"Vendor"
# dex:explanation text:"Wait inside one long call, with heartbeats, until the vendor finishes."
class AwaitVendorTranslation(Step[TranslationRequest]):
    def __init__(self, vendor: VendorService) -> None:
        self._vendor = vendor

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=VENDOR_TRANSLATION_TIMEOUT,
            heartbeat_timeout=VENDOR_HEARTBEAT_TIMEOUT,
            execute_retry=RetryPolicy(maximum_attempts=3),
        ).on_execute_failure_proceed_to(MarkTranslationFailed)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: TranslationRequest
    ) -> StepDecision:
        vendor_job_id = VENDOR_JOB_ID.get(context) or ""
        checks = context.get_last_heartbeat_value(int) or 0
        while True:
            if context.is_cancellation_requested():
                JOB_STATUS.set(context, "canceled")
                return go_to(ReleaseAccountSlot, input)
            status = await asyncio.wait_for(
                self._vendor.get_translation_status(input.account_id, vendor_job_id),
                VENDOR_CALL_TIMEOUT.total_seconds(),
            )
            if status.state is VendorState.DONE:
                TRANSLATED_DOCUMENT_REF.set(context, status.translated_document_ref)
                JOB_STATUS.set(context, "translated")
                return go_to(ReleaseAccountSlot, input)
            checks += 1
            await context.heartbeat(checks)
            await asyncio.sleep(VENDOR_POLL_INTERVAL.total_seconds())


# dex:group group-id:vendor group-label:"Vendor"
# dex:explanation text:"Hand the document to the vendor account; the vendor call is idempotent per translation."
class StartVendorTranslation(Step[TranslationRequest]):
    def __init__(self, vendor: VendorService) -> None:
        self._vendor = vendor

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=VENDOR_CALL_TIMEOUT,
            execute_retry=RetryPolicy(maximum_attempts=5),
        ).on_execute_failure_proceed_to(MarkTranslationFailed)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: TranslationRequest
    ) -> StepDecision:
        vendor_job_id = await asyncio.wait_for(
            self._vendor.start_translation(input), VENDOR_CALL_TIMEOUT.total_seconds()
        )
        VENDOR_JOB_ID.set(context, vendor_job_id)
        JOB_STATUS.set(context, "translating")
        return go_to(AwaitVendorTranslation, input)


class TranslationJobFlow(Flow[TranslationRequest]):
    def __init__(self, gateway: Gateway, vendor: VendorService) -> None:
        self.start_vendor_translation = StartVendorTranslation(vendor)
        self.await_vendor_translation = AwaitVendorTranslation(vendor)
        self.release_account_slot = ReleaseAccountSlot(gateway)
        self.mark_translation_failed = MarkTranslationFailed()

    def get_steps(self) -> StepList[TranslationRequest]:
        return StepList.start_step(self.start_vendor_translation).other_steps(
            self.await_vendor_translation,
            self.release_account_slot,
            self.mark_translation_failed,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            JOB_STATUS, VENDOR_JOB_ID, TRANSLATED_DOCUMENT_REF, FAILURE_DETAIL
        )
