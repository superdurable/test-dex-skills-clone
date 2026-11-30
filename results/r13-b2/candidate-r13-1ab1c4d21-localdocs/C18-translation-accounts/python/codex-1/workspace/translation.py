import asyncio
from dataclasses import dataclass, replace
from datetime import timedelta

from dex import (
    AsyncContext, Attribute, Channel, Context, DexServiceError, Flow,
    FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError,
    FlowNotFoundError, FlowStatus, IdReusePolicy, PersistenceSchema, RPCResult, RetryPolicy,
    StartFlowOptions, Step, StepDecision, StepList, StepOptions, Timer, Wait,
    force_complete, go_to, rpc,
)

from account import INTAKE, Intake
from models import (
    COORDINATION_RETRY, TRANSIENT_CODES, VENDOR_DEADLINE, Document, JobRun, Outcome,
)


@dataclass(frozen=True)
class TranslationState:
    phase: str = "submitted"
    authorized: bool = False
    stop_requested: bool = False
    queued_account_run: str | None = None


DOCUMENT = Attribute("document", Document)
STATE = Attribute("translation-state", TranslationState)
OUTCOME = Attribute("translation-outcome", Outcome)
WAKE = Channel("translation-wake", bool)


# dex:group group-id:admission group-label:"Account admission"
# dex:explanation text:"Save the submission through refusals and wait for the account to authorize the vendor call."
class OfferDocument(Step[int]):
    def __init__(self, services):
        self.services = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_retry=COORDINATION_RETRY)

    def wait_for(self, context: Context, input: int) -> Wait:
        if not input:
            return Wait.skip_immediately()
        return Wait.any_of(WAKE.at_least(1), Timer.by_duration(timedelta(seconds=input)))

    async def execute(self, context: AsyncContext, input: int) -> StepDecision:
        state = STATE.get(context)
        previous = f"queued:{state.queued_account_run}" if state.queued_account_run else state.phase
        if state.stop_requested or state.authorized:
            return go_to(RecordOffer, previous)

        document = DOCUMENT.get(context)
        client = self.services.dex
        job = JobRun(context.flow_id, context.run_id)
        try:
            if state.queued_account_run:
                account = await client.describe_flow(document.account)
                if account.run_id == state.queued_account_run and account.status is FlowStatus.RUNNING:
                    return go_to(RecordOffer, previous)
            reply = await client.invoke_rpc(
                self.services.account.offer, document.account, job,
            )
        except (FlowNotFoundError, FlowNotActiveOrNotFoundError, FlowClosingError):
            try:
                await client.start_flow(
                    self.services.account,
                    document.account,
                    None,
                    StartFlowOptions(
                        id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING,
                    ).with_attribute(INTAKE, Intake()),
                )
            except FlowAlreadyStartedError:
                pass
            except DexServiceError as error:
                if error.code not in TRANSIENT_CODES:
                    raise
            return go_to(RecordOffer, "opening_account")
        except DexServiceError as error:
            if error.code not in TRANSIENT_CODES:
                raise
            if state.queued_account_run:
                return go_to(RecordOffer, previous)
            return go_to(RecordOffer, "retrying_admission")
        phase = f"queued:{reply.account_run_id}" if reply.account_run_id else reply.phase
        return go_to(RecordOffer, phase)


# dex:group group-id:admission group-label:"Account admission"
# dex:explanation text:"Apply the stop or authorization, or set the next durable offer timer."
class RecordOffer(Step[str]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE.lock(),), execute_retry=COORDINATION_RETRY)

    def execute(self, context: Context, input: str) -> StepDecision:
        state = STATE.get(context)
        if state.stop_requested:
            return go_to(WithdrawDocument, 0)
        if state.authorized:
            STATE.set(context, replace(state, phase="translating", queued_account_run=None))
            return go_to(CallVendor, DOCUMENT.get(context))

        phase, _, account_run = input.partition(":")
        updated = replace(state, phase=phase, queued_account_run=account_run or None)
        if updated != state:
            STATE.set(context, updated)
        jitter = sum(context.flow_id.encode()) % 5
        delay = 12 if phase in {"queued", "reserved"} else 2
        return go_to(OfferDocument, delay + jitter)


# dex:group group-id:admission group-label:"Account admission"
# dex:explanation text:"Withdraw a stopped submission from the account waiting list."
class WithdrawDocument(Step[int]):
    def __init__(self, services):
        self.services = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_retry=COORDINATION_RETRY)

    def wait_for(self, context: Context, input: int) -> Wait:
        if not input:
            return Wait.skip_immediately()
        return Wait.until(Timer.by_duration(timedelta(seconds=input)))

    async def execute(self, context: AsyncContext, input: int) -> StepDecision:
        account = DOCUMENT.get(context).account
        job = JobRun(context.flow_id, context.run_id)
        try:
            await self.services.dex.invoke_rpc(self.services.account.withdraw, account, job)
        except (FlowNotFoundError, FlowNotActiveOrNotFoundError, FlowClosingError):
            pass
        except DexServiceError as error:
            if error.code not in TRANSIENT_CODES:
                raise
            return go_to(WithdrawDocument, 3)
        return go_to(FinishTranslation, Outcome("stopped"))


# dex:group group-id:vendor group-label:"Vendor translation"
# dex:explanation text:"Translate once at the vendor using a reference stable across all retries and runs."
class CallVendor(Step[Document]):
    def __init__(self, services):
        self.services = services

    def get_step_options(self) -> StepOptions:
        attempt_limit = timedelta(hours=6, minutes=5)
        return StepOptions(
            execute_method_timeout=attempt_limit,
            heartbeat_timeout=attempt_limit,
            execute_retry=RetryPolicy(maximum_attempts=3, total_duration=timedelta(days=1)),
        ).on_execute_failure_proceed_to(SettleUncertainCall)

    async def execute(self, context: AsyncContext, input: Document) -> StepDecision:
        async with asyncio.timeout(VENDOR_DEADLINE.total_seconds()):
            response = await self.services.vendor.post(
                "/vendor/translations",
                json={
                    "idempotency_key": f"translation:{input.submission_number}",
                    "account": input.account,
                    "submission_number": input.submission_number,
                    "customer_id": input.customer_id,
                    "document_name": input.document_name,
                    "target_language": input.target_language,
                },
            )
        if 400 <= response.status_code < 500 and response.status_code not in {408, 429}:
            return go_to(
                FinishTranslation,
                Outcome("failed", error=f"Vendor rejected the request (HTTP {response.status_code})"),
            )
        response.raise_for_status()
        result = response.json()
        if (
            result["status"] != "translated"
            or result["submission_number"] != input.submission_number
            or result["target_language"] != input.target_language
            or not isinstance(result["vendor_job_id"], str)
            or not result["vendor_job_id"]
        ):
            raise ValueError("Unexpected vendor translation response")
        return go_to(FinishTranslation, Outcome("translated", vendor_job_id=result["vendor_job_id"]))


# dex:group group-id:vendor group-label:"Vendor translation"
# dex:explanation text:"Keep the slot occupied after an ambiguous failure until a possible vendor call has settled."
class SettleUncertainCall(Step[Document]):
    def wait_for(self, context: Context, input: Document) -> Wait:
        return Wait.until(Timer.by_duration(VENDOR_DEADLINE))

    def execute(self, context: Context, input: Document) -> StepDecision:
        return go_to(FinishTranslation, Outcome("failed", error="Vendor call retries exhausted"))


# dex:group group-id:vendor group-label:"Vendor translation"
# dex:explanation text:"Commit the terminal outcome together with any operator stop."
class FinishTranslation(Step[Outcome]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE.lock(),), execute_retry=COORDINATION_RETRY)

    def execute(self, context: Context, input: Outcome) -> StepDecision:
        state = STATE.get(context)
        outcome = replace(input, status="stopped") if state.stop_requested else input
        STATE.set(context, replace(state, phase=outcome.status))
        OUTCOME.set(context, outcome)
        return force_complete(outcome)


class Translation(Flow[int]):
    def __init__(self, services):
        self.offer_document = OfferDocument(services)
        self.record_offer = RecordOffer()
        self.withdraw_document = WithdrawDocument(services)
        self.call_vendor = CallVendor(services)
        self.settle_uncertain_call = SettleUncertainCall()
        self.finish_translation = FinishTranslation()

    def get_steps(self) -> StepList[int]:
        return StepList.start_step(self.offer_document).other_steps(
            self.record_offer, self.withdraw_document, self.call_vendor,
            self.settle_uncertain_call, self.finish_translation,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(DOCUMENT, STATE, OUTCOME, WAKE)

    @rpc(lock_attributes=(STATE.lock(),))
    def authorize(self, context: Context) -> RPCResult[bool]:
        state = STATE.get(context)
        if state.stop_requested:
            return RPCResult(False)
        if not state.authorized:
            STATE.set(context, replace(state, authorized=True))
            WAKE.publish(context, True)
        return RPCResult(True)

    @rpc
    def is_settled(self, context: Context) -> RPCResult[bool]:
        return RPCResult(OUTCOME.get(context) is not None)

    @rpc(lock_attributes=(STATE.lock(),))
    def request_stop(self, context: Context) -> RPCResult[str]:
        state = STATE.get(context)
        if state.phase in {"translated", "failed", "stopped"}:
            return RPCResult(state.phase)
        if not state.stop_requested:
            STATE.set(context, replace(state, stop_requested=True))
            WAKE.publish(context, True)
        return RPCResult("stopping")
