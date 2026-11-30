"""SubmitDocumentFlow: one short run per submission (its Flow ID is the submission number).

It offers the document to the customer's account and retries durably until the account accepts it.
"""

from __future__ import annotations

from datetime import timedelta

from dex import (
    AsyncContext,
    Flow,
    FlowNotActiveOrNotFoundError,
    FlowNotFoundError,
    IdReusePolicy,
    RetryPolicy,
    StartFlowOptions,
    Step,
    StepDecision,
    StepList,
    StepOptions,
    graceful_complete,
)

from translation_accounts.dex_handles import DexHandles
from translation_accounts.translation_document import (
    TranslationDocument,
    choose_vendor_account_flow_id,
)
from translation_accounts.vendor_account_flow import VendorAccountFlow

# A refusal is an error, so Dex backs off and offers again, across Worker restarts.
OFFER_RETRY = RetryPolicy(
    initial_interval=timedelta(seconds=30),
    backoff_coefficient=2.0,
    maximum_interval=timedelta(minutes=15),
    maximum_attempts=0,
    total_duration=timedelta(days=365),
)


# dex:group group-id:offer group-label:"Offer to account"
# dex:explanation text:"Offer the document to its customer's account, opening the account when it is not running."
class OfferToAccount(Step[TranslationDocument]):
    def __init__(self, handles: DexHandles, vendor_account_flow: VendorAccountFlow) -> None:
        self.handles = handles
        self.vendor_account_flow = vendor_account_flow

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_retry=OFFER_RETRY)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: TranslationDocument
    ) -> StepDecision:
        client = self.handles.client()
        account_flow_id = choose_vendor_account_flow_id(input.customer_id)
        try:
            accepted = await client.invoke_rpc(
                self.vendor_account_flow.offer_document, account_flow_id, input
            )
        except (FlowNotActiveOrNotFoundError, FlowNotFoundError):
            # The account is closed: open a new run with this document as its first waiting document.
            # A lost start race raises FlowAlreadyStartedError, and the retry reaches the RPC.
            await client.start_flow(
                self.vendor_account_flow,
                account_flow_id,
                input,
                StartFlowOptions(id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING),
            )
            accepted = True
        if not accepted:
            raise RuntimeError(
                f"account {account_flow_id} refused the document; it is offered again later"
            )
        return graceful_complete(account_flow_id)


class SubmitDocumentFlow(Flow[TranslationDocument]):
    def __init__(self, handles: DexHandles, vendor_account_flow: VendorAccountFlow) -> None:
        self.offer_to_account = OfferToAccount(handles, vendor_account_flow)

    def get_steps(self) -> StepList[TranslationDocument]:
        return StepList.start_step(self.offer_to_account)
