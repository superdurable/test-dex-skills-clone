import asyncio
from dataclasses import dataclass
from datetime import timedelta

import httpx
from dex import (
    AsyncContext, Attribute, Context, Flow, PersistenceSchema, RPCResult, RetryPolicy,
    Step, StepDecision, StepList, StepOptions, Timer, Wait, force_fail, go_to,
    graceful_complete, rpc,
)

from .models import Delivery, TranslationResult, VENDOR_WINDOW

JOB = Attribute("translation-job", Delivery)
STOP = Attribute("stop-requested", bool)
RESULT = Attribute("translation-result", TranslationResult)
SETTLED = Attribute("vendor-settled", bool)
VENDOR_TIMEOUT = VENDOR_WINDOW + timedelta(minutes=2)
MAX_VENDOR_ATTEMPTS = 3


@dataclass(frozen=True)
class VendorAttempt:
    delivery: Delivery
    number: int


# dex:group group-id:prepare group-label:"Prepare"
# dex:explanation text:"Allow a stop request before the vendor call begins."
class PrepareTranslation(Step[Delivery]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STOP.lock(),))

    def execute(self, context: Context, input: Delivery) -> StepDecision:
        if not STOP.get(context):
            return go_to(CallVendor, VendorAttempt(input, 1))
        SETTLED.set(context, True)
        RESULT.set(context, TranslationResult("stopped"))
        return force_fail("Translation stopped before its vendor call")


# dex:group group-id:vendor group-label:"Translate document"
# dex:explanation text:"Send the document to the vendor using the stable translation number as its reference."
class CallVendor(Step[VendorAttempt]):
    def __init__(self, http: httpx.AsyncClient) -> None:
        self.http = http

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=VENDOR_TIMEOUT + timedelta(minutes=2),
            heartbeat_timeout=timedelta(minutes=1),
            execute_retry=RetryPolicy(maximum_attempts=1),
        ).on_execute_failure_proceed_to(RecoverVendorCall)

    async def execute(self, context: AsyncContext, input: VendorAttempt) -> StepDecision:
        if STOP.get(context):
            if input.number == 1:
                return go_to(FinishTranslation, TranslationResult("stopped"))
            return go_to(SettleUncertainCall, input.delivery)
        if context.is_cancellation_requested():
            raise asyncio.CancelledError
        doc = input.delivery.document
        body = {
            "idempotency_key": doc.translation_number,
            "account": doc.account,
            "submission_number": doc.submission_number,
            "customer_id": doc.customer_id,
            "document_name": doc.document_name,
            "target_language": doc.target_language,
        }
        async with asyncio.timeout(VENDOR_TIMEOUT.total_seconds()):
            request = asyncio.create_task(self.http.post("/vendor/translations", json=body))
            try:
                while not request.done():
                    done, _ = await asyncio.wait((request,), timeout=15)
                    if not done:
                        if context.is_cancellation_requested():
                            raise asyncio.CancelledError
                        await context.heartbeat()
                response = await request
            finally:
                if not request.done():
                    request.cancel()
                    await asyncio.gather(request, return_exceptions=True)

        if response.status_code in (408, 429) or response.status_code >= 500:
            response.raise_for_status()
        if response.status_code != 200:
            result = TranslationResult("failed", error=f"Vendor returned HTTP {response.status_code}")
            return go_to(FinishTranslation, result)

        data = response.json()
        vendor_job_id = data["vendor_job_id"]
        if not isinstance(vendor_job_id, str) or not vendor_job_id or (
            data.get("submission_number") != doc.submission_number
            or data.get("target_language") != doc.target_language
            or data.get("status") != "translated"
        ):
            raise ValueError("Vendor response did not match the translation request")
        return go_to(FinishTranslation, TranslationResult("translated", vendor_job_id))


# dex:group group-id:vendor group-label:"Translate document"
# dex:explanation text:"Check for a stop before scheduling another call with the same reference."
class RecoverVendorCall(Step[VendorAttempt]):
    def wait_for(self, context: Context, input: VendorAttempt) -> Wait:
        return Wait.until(Timer.by_duration(timedelta(seconds=2 ** input.number)))

    def execute(self, context: Context, input: VendorAttempt) -> StepDecision:
        if STOP.get(context) or input.number >= MAX_VENDOR_ATTEMPTS:
            return go_to(SettleUncertainCall, input.delivery)
        return go_to(CallVendor, VendorAttempt(input.delivery, input.number + 1))


# dex:group group-id:vendor group-label:"Translate document"
# dex:explanation text:"Hold the slot through the vendor completion window after an uncertain call."
class SettleUncertainCall(Step[Delivery]):
    def wait_for(self, context: Context, input: Delivery) -> Wait:
        return Wait.until(Timer.by_duration(VENDOR_WINDOW))

    def execute(self, context: Context, input: Delivery) -> StepDecision:
        result = TranslationResult("failed", error="Vendor outcome could not be confirmed")
        return go_to(FinishTranslation, result)


# dex:group group-id:result group-label:"Record result"
# dex:explanation text:"Record the vendor outcome or complete a pending operator stop."
class FinishTranslation(Step[TranslationResult]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STOP.lock(),))

    def execute(self, context: Context, input: TranslationResult) -> StepDecision:
        SETTLED.set(context, True)
        if STOP.get(context):
            RESULT.set(context, TranslationResult("stopped", input.vendor_job_id))
            return force_fail("Translation stopped")
        RESULT.set(context, input)
        if input.status == "translated":
            return graceful_complete(input)
        return force_fail(input.error)


class TranslationFlow(Flow[Delivery]):
    def __init__(self, http: httpx.AsyncClient) -> None:
        self.prepare = PrepareTranslation()
        self.call = CallVendor(http)
        self.recover = RecoverVendorCall()
        self.settle = SettleUncertainCall()
        self.finish = FinishTranslation()

    def get_steps(self) -> StepList[Delivery]:
        return StepList.start_step(self.prepare).other_steps(
            self.call, self.recover, self.settle, self.finish,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(JOB, STOP, RESULT, SETTLED)

    @rpc(lock_attributes=(STOP.lock(),))
    def request_stop(self, context: Context, delivery_id: str) -> RPCResult[str]:
        job = JOB.get(context)
        if job is None or job.delivery_id != delivery_id or RESULT.get(context) is not None:
            return RPCResult("already_finished")
        STOP.set(context, True)
        return RPCResult("stopping")
