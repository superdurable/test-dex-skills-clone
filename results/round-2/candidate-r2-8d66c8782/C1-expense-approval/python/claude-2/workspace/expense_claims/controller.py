"""Minimal controller: starts the process (Worker + Client) and exposes every user action."""

import asyncio
import os
from dataclasses import dataclass
from decimal import Decimal

from dex import (
    AsyncClient,
    AsyncWorker,
    BlobCacheConfig,
    ClientOptions,
    FlowAlreadyStartedError,
    FlowNotActiveOrNotFoundError,
    FlowNotFoundError,
    IdReusePolicy,
    Registry,
    RpcLockConflictError,
    StartFlowOptions,
    StepExecutionId,
    WaitForStepCompletionOptions,
    WorkerOptions,
    open_blob_cache,
)
from datetime import timedelta

from .flow import (
    CLAIM,
    ClaimRequest,
    ClaimState,
    DecisionInput,
    DecisionResult,
    EvaluateClaim,
    ExpenseClaimFlow,
)
from .payroll import FixedResultPayroll, PayrollService


class ClaimConflictError(Exception):
    """The claim number is already used by a different claim."""


class ClaimNotFoundError(Exception):
    pass


def flow_id_for(claim_number: str) -> str:
    return f"expense-claim-{claim_number}"


class ExpenseClaimController:
    def __init__(
        self,
        server_address: str = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801"),
        payroll: PayrollService | None = None,
        finance_director: str = "finance-director",
        blob_cache_dir: str = ".dex-blob-cache",
    ) -> None:
        self.server_address = server_address
        self.flow = ExpenseClaimFlow(payroll or FixedResultPayroll(), finance_director)
        self._blob_cache_dir = blob_cache_dir
        self._worker_task: asyncio.Task[None] | None = None

    # -- lifecycle -------------------------------------------------------------------------

    async def start(self) -> None:
        self._cache = open_blob_cache(BlobCacheConfig(self._blob_cache_dir, 1 << 28))
        registry = Registry([self.flow], allow_async_handlers=True)
        self._worker = AsyncWorker(
            registry, self._cache, WorkerOptions(server_address=self.server_address)
        )
        self.client = AsyncClient(
            registry, self._cache, ClientOptions(server_address=self.server_address)
        )
        self._worker_task = asyncio.create_task(self._worker.start())
        await self._worker.wait_pull_registered(timeout=30)

    async def close(self) -> None:
        await self._worker.close()
        if self._worker_task is not None:
            await self._worker_task
        await self.client.close()
        self._cache.close()

    # -- user actions ----------------------------------------------------------------------

    async def submit_claim(
        self,
        claim_number: str,
        employee: str,
        manager: str,
        amount_usd: Decimal | str,
        description: str,
    ) -> ClaimState:
        """Employee submits a claim. The Flow decides whether it is auto-approved."""
        amount = Decimal(amount_usd)
        cents = int(amount * 100)
        if cents != amount * 100 or cents <= 0:
            raise ValueError("amount must be a positive USD amount with at most two decimals")
        request = ClaimRequest(claim_number, employee, manager, cents, description)
        try:
            await self.client.start_flow(
                self.flow,
                flow_id_for(claim_number),
                request,
                StartFlowOptions(
                    request_id=f"submit-{claim_number}-{employee}-{manager}-{cents}-{description}",
                    ignore_already_started=True,
                    id_reuse_policy=IdReusePolicy.DISALLOW,
                ),
            )
        except FlowAlreadyStartedError as error:
            raise ClaimConflictError(claim_number) from error
        # The first Step computes the initial status; wait for it so the view is complete.
        await self.client.wait_for_step_completion(
            flow_id_for(claim_number),
            StepExecutionId(EvaluateClaim.__name__),
            WaitForStepCompletionOptions(request_timeout=timedelta(seconds=30)),
        )
        return await self.get_claim(claim_number)

    async def decide_as_manager(
        self, claim_number: str, manager: str, approve: bool, comment: str = ""
    ) -> DecisionResult:
        return await self._decide(
            claim_number, self.flow.decide_claim_as_manager, DecisionInput(manager, approve, comment)
        )

    async def decide_as_finance_director(
        self, claim_number: str, finance_director: str, approve: bool, comment: str = ""
    ) -> DecisionResult:
        return await self._decide(
            claim_number,
            self.flow.decide_claim_as_finance_director,
            DecisionInput(finance_director, approve, comment),
        )

    async def retry_payroll(self, claim_number: str) -> bool:
        """Finance asks for another payroll attempt after automatic retries gave up."""
        try:
            result = await self._invoke(claim_number, self.flow.retry_payroll_payment, None)
        except FlowNotActiveOrNotFoundError:
            return False
        return bool(result)

    # -- reads -----------------------------------------------------------------------------

    async def get_claim(self, claim_number: str) -> ClaimState:
        """Current state, readable while running and after the claim is closed."""
        try:
            values = await self.client.get_attributes(flow_id_for(claim_number), CLAIM)
        except FlowNotFoundError as error:
            raise ClaimNotFoundError(claim_number) from error
        state = values.get(CLAIM)
        if state is None:
            raise ClaimNotFoundError(claim_number)
        return state

    # -- internals -------------------------------------------------------------------------

    async def _decide(self, claim_number, method, decision: DecisionInput) -> DecisionResult:
        try:
            return await self._invoke(claim_number, method, decision)
        except FlowNotActiveOrNotFoundError:
            # The claim finished before this decision could be applied.
            state = await self.get_claim(claim_number)
            return DecisionResult(False, f"the claim is already closed ({state.status})", state.status)

    async def _invoke(self, claim_number: str, method, arg):
        delay = 0.05
        for attempt in range(8):
            try:
                if arg is None:
                    return await self.client.invoke_rpc(method, flow_id_for(claim_number))
                return await self.client.invoke_rpc(method, flow_id_for(claim_number), arg)
            except RpcLockConflictError:
                # Another decision or a Step holds the claim; retry with bounded backoff.
                if attempt == 7:
                    raise
                await asyncio.sleep(delay)
                delay = min(delay * 2, 1.0)
