"""A minimal controller: submit a claim, approve or reject it, and read its state."""

from __future__ import annotations

import os
from dataclasses import dataclass

from dex import (
    AsyncClient,
    BlobCacheConfig,
    ClientOptions,
    FlowAlreadyStartedError,
    Registry,
    RpcLockConflictError,
    WorkerInvocationError,
    open_blob_cache,
)

from expense_claims.expense_claim_flow import (
    CLAIM_NOT_AWAITING_DECIDER_ERROR_TYPE,
    CLAIM_STATUS,
    DECISION_COMMENT,
    PAYMENT_NUMBER,
    ClaimDecisionRequest,
    ExpenseClaim,
    ExpenseClaimFlow,
)
from expense_claims.payroll_service import PayrollServiceClient


@dataclass(frozen=True)
class ClaimState:
    status: str | None
    payment_number: str | None
    comment: str | None


def claim_flow_id(claim_number: str) -> str:
    return f"expense-claim-{claim_number}"


class ExpenseClaimController:
    def __init__(self, client: AsyncClient, flow: ExpenseClaimFlow) -> None:
        self.client = client
        self.flow = flow

    async def submit_claim(self, claim: ExpenseClaim) -> str:
        """Starts one run per claim number; a repeated submit of the same claim starts nothing new."""
        flow_id = claim_flow_id(claim.claim_number)
        try:
            await self.client.start_flow(self.flow, flow_id, claim)
        except FlowAlreadyStartedError:
            pass
        return flow_id

    async def decide_claim(
        self, claim_number: str, approve: bool, request: ClaimDecisionRequest
    ) -> bool:
        """Returns False when the decision was not accepted, for example because another one counted first."""
        rpc_method = self.flow.approve_claim if approve else self.flow.reject_claim
        try:
            await self.client.invoke_rpc(rpc_method, claim_flow_id(claim_number), request)
        except RpcLockConflictError:
            return False
        except WorkerInvocationError as error:
            if error.worker_error_type == CLAIM_NOT_AWAITING_DECIDER_ERROR_TYPE:
                return False
            raise
        return True

    async def read_claim(self, claim_number: str) -> ClaimState:
        values = await self.client.get_attributes(
            claim_flow_id(claim_number), CLAIM_STATUS, PAYMENT_NUMBER, DECISION_COMMENT
        )
        return ClaimState(
            status=values.get(CLAIM_STATUS),
            payment_number=values.get(PAYMENT_NUMBER),
            comment=values.get(DECISION_COMMENT),
        )


def new_expense_claim_controller(
    server_address: str = os.environ.get("DEX_SERVER_ADDRESS", "localhost:8801"),
) -> ExpenseClaimController:
    flow = ExpenseClaimFlow(PayrollServiceClient())
    cache = open_blob_cache(
        BlobCacheConfig(directory=".dex-blob-cache/expense-claims", max_bytes=1 << 28)
    )
    client = AsyncClient(Registry([flow]), cache, ClientOptions(server_address=server_address))
    return ExpenseClaimController(client, flow)
