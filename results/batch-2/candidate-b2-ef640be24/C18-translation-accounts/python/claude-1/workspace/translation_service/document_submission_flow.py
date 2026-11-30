"""A customer's submission: durable until its vendor account has accepted the document."""

from datetime import timedelta

from dex import (
    AsyncContext,
    Attribute,
    Context,
    Flow,
    PersistenceSchema,
    RetryPolicy,
    Step,
    StepDecision,
    StepList,
    StepOptions,
    Timer,
    Wait,
    go_to,
    graceful_complete,
)

from translation_service.gateway import Gateway
from translation_service.models import (
    SubmissionRequest,
    SubmissionResult,
    TranslationRequest,
    account_for_customer,
    translation_flow_id,
)

# How long a refused document waits before it is offered to its account again.
REOFFER_DELAY = timedelta(minutes=5)

SUBMISSION_STATUS = Attribute("submission-status", str)
TRANSLATION_ID = Attribute("translation-id", str)
ACCOUNT_ID = Attribute("account-id", str)
OFFER_ATTEMPTS = Attribute("offer-attempts", int)


# dex:group group-id:offer group-label:"Offer"
# dex:explanation text:"Wait before offering a refused document to its account again."
class WaitBeforeReoffer(Step[SubmissionRequest]):
    def wait_for(self, context: Context, input: SubmissionRequest) -> Wait:
        return Wait.until(Timer.by_duration(REOFFER_DELAY))

    def execute(self, context: Context, input: SubmissionRequest) -> StepDecision:
        return go_to(OfferToAccount, input)


# dex:group group-id:offer group-label:"Offer"
# dex:explanation text:"Offer the document to the customer's account; a refusal is retried later."
class OfferToAccount(Step[SubmissionRequest]):
    def __init__(self, gateway: Gateway) -> None:
        self._gateway = gateway

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=60),
            execute_retry=RetryPolicy(maximum_attempts=1000, total_duration=timedelta(days=30)),
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: SubmissionRequest
    ) -> StepDecision:
        account_id = account_for_customer(input.customer_id)
        translation_id = translation_flow_id(input.submission_id)
        TRANSLATION_ID.set(context, translation_id)
        ACCOUNT_ID.set(context, account_id)
        request = TranslationRequest(
            translation_id=translation_id,
            submission_id=input.submission_id,
            customer_id=input.customer_id,
            account_id=account_id,
            document_id=input.document_id,
            source_language=input.source_language,
            target_language=input.target_language,
        )
        result = await self._gateway.offer_to_account(request)
        if result.accepted:
            SUBMISSION_STATUS.set(context, "accepted")
            return graceful_complete(SubmissionResult(translation_id, account_id))
        OFFER_ATTEMPTS.set(context, (OFFER_ATTEMPTS.get(context) or 0) + 1)
        SUBMISSION_STATUS.set(context, f"refused: {result.refusal_reason}")
        return go_to(WaitBeforeReoffer, input)


class DocumentSubmissionFlow(Flow[SubmissionRequest]):
    def __init__(self, gateway: Gateway) -> None:
        self.offer_to_account = OfferToAccount(gateway)
        self.wait_before_reoffer = WaitBeforeReoffer()

    def get_steps(self) -> StepList[SubmissionRequest]:
        return StepList.start_step(self.offer_to_account).other_steps(self.wait_before_reoffer)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(SUBMISSION_STATUS, TRANSLATION_ID, ACCOUNT_ID, OFFER_ATTEMPTS)
