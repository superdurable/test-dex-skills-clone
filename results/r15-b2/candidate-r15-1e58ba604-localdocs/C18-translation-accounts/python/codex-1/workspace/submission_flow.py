import logging
from datetime import datetime, timedelta

from dex import (
    AsyncContext, Attribute, Context, DexServiceError, Flow,
    FlowNotActiveOrNotFoundError, PersistenceSchema, RPCInvokeOptions, RpcLockConflictError,
    Step, StepDecision, StepList, StepOptions, Timer, Wait, go_to,
    graceful_complete,
)

from account_flow import AccountState, INTAKE, Offer
from model import Work, start_once

SUBMISSION = Attribute("submission-work", Work)
ADMISSION = Attribute("admission-status", str)
SUBMITTED_AT = Attribute("submission-started-at", datetime)
REOFFER_DELAY = timedelta(seconds=5)
LOG = logging.getLogger(__name__)


async def ensure_account(runtime, account: str) -> None:
    await runtime.client.start_flow(
        runtime.account, account, None, start_once(account).with_attribute(INTAKE, AccountState()),
    )


async def start_submission(runtime, work: Work) -> None:
    flow_id = work.submission_flow_id
    await runtime.client.start_flow(
        runtime.submission, flow_id, work,
        start_once(flow_id).with_attribute(SUBMISSION, work).with_attribute(ADMISSION, "pending"),
    )


# dex:group group-id:admission group-label:"Account admission"
# dex:explanation text:"Offer the durable submission and delay another attempt after refusal."
class OfferDocument(Step[Work]):
    def __init__(self, runtime):
        self.runtime = runtime

    def get_step_options(self) -> StepOptions:
        return StepOptions().on_execute_failure_proceed_to(ResumeOffering)

    def wait_for(self, context: Context, input: Work) -> Wait:
        if ADMISSION.get(context) == "pending":
            return Wait.skip_immediately()
        return Wait.until(Timer.by_duration(REOFFER_DELAY))

    async def execute(self, context: AsyncContext, input: Work) -> StepDecision:
        account = input.document.account
        options = RPCInvokeOptions(request_id=f"offer:{context.run_id}:{context.step_execution_id}")
        try:
            submitted_at = SUBMITTED_AT.get(context)
            if submitted_at is None:
                # The handler's flow_started_at has second precision in this
                # SDK. Describe the run once to distinguish same-second closes.
                info = await self.runtime.client.describe_flow(context.flow_id)
                submitted_at = info.started_at
                SUBMITTED_AT.set(context, submitted_at)
            offer = Offer(input, submitted_at)
            try:
                reply = await self.runtime.client.invoke_rpc(
                    self.runtime.account.offer_document, account, offer, options=options,
                )
            except FlowNotActiveOrNotFoundError:
                await ensure_account(self.runtime, account)
                reply = await self.runtime.client.invoke_rpc(
                    self.runtime.account.offer_document, account, offer, options=options,
                )
        except RpcLockConflictError:
            reply = "busy"
        except DexServiceError as error:
            LOG.warning("Account offer for %s deferred: %s", input.submission_flow_id, error)
            reply = "unavailable"

        ADMISSION.set(context, reply)
        if reply == "admitted":
            return graceful_complete(input.job_flow_id)
        return go_to(OfferDocument, input)


# dex:group group-id:admission group-label:"Account admission"
# dex:explanation text:"Keep the submission available for another durable offer."
class ResumeOffering(Step[Work]):
    def execute(self, context: Context, input: Work) -> StepDecision:
        ADMISSION.set(context, "unavailable")
        return go_to(OfferDocument, input)


class SubmissionFlow(Flow[Work]):
    def __init__(self, runtime):
        self.offer = OfferDocument(runtime)
        self.resume = ResumeOffering()

    def get_steps(self) -> StepList[Work]:
        return StepList.start_step(self.offer).other_steps(self.resume)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(SUBMISSION, ADMISSION, SUBMITTED_AT)
