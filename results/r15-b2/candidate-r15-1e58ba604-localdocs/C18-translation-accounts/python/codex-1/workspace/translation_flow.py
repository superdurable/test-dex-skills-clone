import asyncio
from dataclasses import dataclass, replace
from datetime import timedelta

import httpx
from dex import (
    AsyncContext, Attribute, Context, Flow, PersistenceSchema, RPCResult,
    RetryPolicy, Step, StepDecision, StepList, StepOptions, Timer, Wait,
    force_fail, go_to, graceful_complete, rpc,
)

from model import Work

VENDOR_MAX = timedelta(hours=6)
CALL_TIMEOUT = VENDOR_MAX + timedelta(seconds=30)
METHOD_TIMEOUT = VENDOR_MAX + timedelta(minutes=5)
DEFINITE_REJECTIONS = {400, 401, 403, 404, 405, 413, 415, 422}


@dataclass(frozen=True)
class TranslationState:
    phase: str = "scheduled"
    stop_requested: bool = False
    vendor_job_id: str = ""
    error: str = ""


@dataclass(frozen=True)
class VendorOutcome:
    vendor_job_id: str = ""
    error: str = ""


JOB = Attribute("translation-work", Work)
JOB_STATE = Attribute("translation-state", TranslationState)
JOB_LOCK = JOB_STATE.lock()


# dex:group group-id:translation group-label:"Translate document"
# dex:explanation text:"Decide whether the translation can start."
class PrepareTranslation(Step[Work]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(JOB_LOCK,))

    def execute(self, context: Context, input: Work) -> StepDecision:
        state = JOB_STATE.get(context)
        if state.stop_requested:
            JOB_STATE.set(context, replace(state, phase="stopped"))
            return graceful_complete("stopped")
        JOB_STATE.set(context, replace(state, phase="translating"))
        return go_to(CallVendor, input)


# dex:group group-id:translation group-label:"Translate document"
# dex:explanation text:"Call the vendor with the stable translation reference."
class CallVendor(Step[Work]):
    def __init__(self, runtime):
        self.runtime = runtime

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=METHOD_TIMEOUT,
            heartbeat_timeout=METHOD_TIMEOUT,
            execute_retry=RetryPolicy(maximum_attempts=2, total_duration=METHOD_TIMEOUT),
        ).on_execute_failure_proceed_to(RetryVendor)

    async def execute(self, context: AsyncContext, input: Work) -> StepDecision:
        document = input.document
        async with asyncio.timeout(CALL_TIMEOUT.total_seconds()):
            response = await self.runtime.vendor.post(
                "/vendor/translations",
                json={
                    "idempotency_key": input.translation_number,
                    "account": document.account,
                    "submission_number": document.submission_number,
                    "customer_id": document.customer_id,
                    "document_name": document.document_name,
                    "target_language": document.target_language,
                },
            )
        if response.status_code in DEFINITE_REJECTIONS:
            return go_to(FinishTranslation, VendorOutcome(error=f"Vendor HTTP {response.status_code}"))
        response.raise_for_status()
        result = response.json()
        if (
            result.get("status") != "translated"
            or result.get("submission_number") != document.submission_number
            or result.get("target_language") != document.target_language
            or not isinstance(result.get("vendor_job_id"), str)
            or not result["vendor_job_id"]
        ):
            raise ValueError("Unexpected translation vendor response")
        return go_to(FinishTranslation, VendorOutcome(vendor_job_id=result["vendor_job_id"]))


# dex:group group-id:translation group-label:"Translate document"
# dex:explanation text:"Reconcile an uncertain vendor result with the same reference."
class RetryVendor(Step[Work]):
    def wait_for(self, context: Context, input: Work) -> Wait:
        return Wait.until(Timer.by_duration(timedelta(seconds=30)))

    def execute(self, context: Context, input: Work) -> StepDecision:
        return go_to(CallVendor, input)


# dex:group group-id:translation group-label:"Translate document"
# dex:explanation text:"Commit the outcome and honor any stop request."
class FinishTranslation(Step[VendorOutcome]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(JOB_LOCK,))

    def execute(self, context: Context, input: VendorOutcome) -> StepDecision:
        state = JOB_STATE.get(context)
        if state.stop_requested:
            JOB_STATE.set(context, TranslationState("stopped", True, input.vendor_job_id, input.error))
            return graceful_complete("stopped")
        if input.error:
            JOB_STATE.set(context, TranslationState("failed", error=input.error))
            return force_fail(input.error)
        JOB_STATE.set(context, TranslationState("translated", vendor_job_id=input.vendor_job_id))
        return graceful_complete(input.vendor_job_id)


class TranslationFlow(Flow[Work]):
    def __init__(self, runtime):
        self.prepare = PrepareTranslation()
        self.call_vendor = CallVendor(runtime)
        self.retry_vendor = RetryVendor()
        self.finish = FinishTranslation()

    def get_steps(self) -> StepList[Work]:
        return StepList.start_step(self.prepare).other_steps(
            self.call_vendor, self.retry_vendor, self.finish,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(JOB, JOB_STATE)

    @rpc(lock_attributes=(JOB_LOCK,))
    def stop_translation(self, context: Context) -> RPCResult[str]:
        state = JOB_STATE.get(context)
        if state.phase in ("stopped", "failed", "translated"):
            return RPCResult(state.phase)
        JOB_STATE.set(context, replace(state, stop_requested=True))
        return RPCResult("stop-requested")
