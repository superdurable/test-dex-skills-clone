"""Late-bound handle that lets Steps reach the Client and the other Flows.

The Client is built from the Registry, and the Registry holds the Steps, so
the Steps cannot receive the Client in their constructors. The composition
module fills this in once, before the Worker starts.
"""

import asyncio

from dex import (
    AsyncClient,
    Flow,
    FlowAlreadyStartedError,
    FlowClosingError,
    FlowNotActiveOrNotFoundError,
    FlowNotFoundError,
    IdReusePolicy,
    RpcLockConflictError,
    StartFlowOptions,
)

from translation_service.models import (
    AccountStart,
    OfferResult,
    TranslationRequest,
    account_flow_id,
)

OFFER_ATTEMPTS = 8
LOCK_BACKOFF_SECONDS = 0.1


class Gateway:
    def __init__(self) -> None:
        self._client: AsyncClient | None = None
        self.account_flow: Flow[AccountStart] | None = None
        self.job_flow: Flow[TranslationRequest] | None = None

    @property
    def client(self) -> AsyncClient:
        if self._client is None:
            raise RuntimeError("Gateway used before the Client was attached")
        return self._client

    def attach(
        self,
        client: AsyncClient,
        account_flow: Flow[AccountStart],
        job_flow: Flow[TranslationRequest],
    ) -> None:
        self._client = client
        self.account_flow = account_flow
        self.job_flow = job_flow

    async def offer_to_account(self, request: TranslationRequest) -> OfferResult:
        """Offer one document to its account, opening the account Flow when it is shut down.

        Safe to repeat: the account ignores an id it already holds or has finished.
        """
        account = self.account_flow
        if account is None:
            raise RuntimeError("Gateway used before the Flows were attached")
        flow_id = account_flow_id(request.account_id)
        for _ in range(OFFER_ATTEMPTS):
            try:
                await self.client.start_flow(
                    account,
                    flow_id,
                    AccountStart(request.account_id),
                    StartFlowOptions(id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING),
                )
            except FlowAlreadyStartedError:
                pass  # the account is open and running
            try:
                return await self.client.invoke_rpc(
                    account.offer_document, flow_id, request  # type: ignore[attr-defined]
                )
            except (FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowClosingError):
                continue  # the account shut down between start and offer: open it again
            except RpcLockConflictError:
                await asyncio.sleep(LOCK_BACKOFF_SECONDS)  # the account is busy dispatching
        raise RuntimeError(f"account {request.account_id} did not accept the offer call")
