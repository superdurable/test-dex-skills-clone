"""Minimal controller: starts claims, triggers every user action, reads state."""

import asyncio
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    AsyncClient,
    AsyncWorker,
    AttributeMatch,
    BlobCacheConfig,
    DexServiceError,
    ClientOptions,
    FlowAlreadyStartedError,
    FlowNotActiveOrNotFoundError,
    FlowNotFoundError,
    IdReusePolicy,
    PullWorkerOptions,
    RpcLockConflictError,
    Registry,
    StartFlowOptions,
    StepExecutionId,
    TimerId,
    WaitForAttributeOptions,
    WorkerOptions,
    open_blob_cache,
)

from expense_claims.flow import (
    CLAIM,
    DECISION,
    PAYMENT_NUMBER,
    PAYROLL_STATE,
    PENDING_DECIDER,
    STATUS,
    ClaimDecision,
    ClaimRequest,
    DecisionReceipt,
    DecisionRequest,
    ExpenseClaimFlow,
)
from expense_claims.services import PayrollService


@dataclass(frozen=True)
class ClaimView:
    claim_number: str
    employee: str
    manager: str
    amount_cents: int
    description: str
    status: str  # awaiting-manager, awaiting-finance-director, approved, rejected, paid
    pending_decider: str  # manager, finance-director, or none
    decision: ClaimDecision | None
    payment_number: str | None
    payroll_state: str | None


def flow_id_for(claim_number: str) -> str:
    return f"expense-claim-{claim_number}"


class ClaimNotFound(Exception):
    pass


class ClaimController:
    def __init__(self, client: AsyncClient, flow: ExpenseClaimFlow) -> None:
        self._client = client
        self._flow = flow

    async def submit_claim(self, request: ClaimRequest) -> str:
        """Start the claim's Flow. Repeating the same submission is accepted."""
        try:
            await self._client.start_flow(
                self._flow,
                flow_id_for(request.claim_number),
                request,
                StartFlowOptions(
                    request_id=f"submit-{request.claim_number}-{request.employee}-{request.manager}-{request.amount_cents}-{request.description}",
                    ignore_already_started=True,
                    id_reuse_policy=IdReusePolicy.DISALLOW,
                ),
            )
        except FlowAlreadyStartedError as error:
            raise ValueError(f"claim {request.claim_number} already exists with different content") from error
        return request.claim_number

    async def manager_decides(
        self, claim_number: str, manager: str, approved: bool, comment: str | None = None
    ) -> DecisionReceipt:
        """The receipt says whether the decision was accepted; when not, it says why."""
        return await self._decide(self._flow.decide_as_manager, claim_number, DecisionRequest(manager, approved, comment))

    async def finance_director_decides(
        self, claim_number: str, director: str, approved: bool, comment: str | None = None
    ) -> DecisionReceipt:
        return await self._decide(
            self._flow.decide_as_finance_director, claim_number, DecisionRequest(director, approved, comment)
        )

    async def _decide(self, rpc_method, claim_number: str, request: DecisionRequest) -> DecisionReceipt:
        delay = 0.1
        for attempt in range(8):
            try:
                return await self._client.invoke_rpc(rpc_method, flow_id_for(claim_number), request)
            except RpcLockConflictError:
                # A Step or another decision holds the gate for a moment; retry, then re-judge.
                if attempt == 7:
                    raise
                await asyncio.sleep(delay)
                delay = min(delay * 2, 2.0)
            except FlowNotActiveOrNotFoundError:
                return DecisionReceipt(False, "The claim is already closed; no further decision is accepted.")
        raise AssertionError("unreachable")

    async def get_claim(self, claim_number: str) -> ClaimView:
        """Current state; also works for closed claims."""
        try:
            values = await self._client.get_attributes(
                flow_id_for(claim_number), CLAIM, STATUS, PENDING_DECIDER, DECISION, PAYMENT_NUMBER, PAYROLL_STATE
            )
        except FlowNotFoundError as error:
            raise ClaimNotFound(claim_number) from error
        claim = values.get(CLAIM)
        status = values.get(STATUS)
        if claim is None or not status:
            raise ClaimNotFound(claim_number)  # not started, or not reviewed yet
        return ClaimView(
            claim_number=claim.claim_number,
            employee=claim.employee,
            manager=claim.manager,
            amount_cents=claim.amount_cents,
            description=claim.description,
            status=status,
            pending_decider=values.get(PENDING_DECIDER) or "none",
            decision=values.get(DECISION),
            payment_number=values.get(PAYMENT_NUMBER) or None,
            payroll_state=values.get(PAYROLL_STATE) or None,
        )

    async def wait_for_status(self, claim_number: str, status: str, timeout: timedelta = timedelta(seconds=30)) -> None:
        """Wait until the claim shows `status`. A claim that already closed is read from its retained state."""
        try:
            await self._client.wait_for_attribute_match(
                flow_id_for(claim_number),
                STATUS,
                AttributeMatch.equal_to(status),
                WaitForAttributeOptions(request_timeout=timeout),
            )
        except FlowNotActiveOrNotFoundError:
            view = await self.get_claim(claim_number)
            if view.status != status:
                raise

    async def skip_manager_deadline(self, claim_number: str) -> None:
        """Operations aid: fire the manager's 3-day timer now. The deadline itself stays 3 days.

        The status is committed one step before the Timer is armed, so retry briefly.
        """
        for attempt in range(20):
            try:
                await self._client.skip_timer(
                    flow_id_for(claim_number), StepExecutionId("AwaitManagerDecision"), TimerId(condition_index=0)
                )
                return
            except DexServiceError:
                if attempt == 19:
                    raise
                await asyncio.sleep(0.5)


class Application:
    """Wires Registry, Worker, and Client for one process."""

    def __init__(
        self, server_address: str, payroll: PayrollService | None = None, cache_dir: str = ".dex-blob-cache"
    ) -> None:
        self.flow = ExpenseClaimFlow(payroll or PayrollService())
        registry = Registry([self.flow], allow_async_handlers=True)
        self._cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
        self._worker = AsyncWorker(
            registry,
            self._cache,
            WorkerOptions(server_address=server_address, pull=PullWorkerOptions(max_concurrent_tasks=8)),
        )
        self._client = AsyncClient(registry, self._cache, ClientOptions(server_address=server_address))
        self.controller = ClaimController(self._client, self.flow)
        self._task: asyncio.Task[None] | None = None

    async def start(self) -> ClaimController:
        self._task = asyncio.create_task(self._worker.start())
        await self._worker.wait_pull_registered(timeout=30)
        return self.controller

    async def close(self) -> None:
        await self._worker.close()
        if self._task:
            await self._task
        await self._client.close()
        self._cache.close()


async def demo(server_address: str) -> None:
    import uuid

    app = Application(server_address)
    c = await app.start()
    try:
        n = uuid.uuid4().hex[:8]
        small, mid, late = f"S-{n}", f"M-{n}", f"L-{n}"
        await c.submit_claim(ClaimRequest(small, "ada", "grace", 120_00, "Taxi"))
        await c.wait_for_status(small, "paid")
        print("small:", await c.get_claim(small))

        await c.submit_claim(ClaimRequest(mid, "ada", "grace", 900_00, "Conference"))
        await c.wait_for_status(mid, "awaiting-manager")
        print("wrong manager:", await c.manager_decides(mid, "mallory", True))
        print("manager:", await c.manager_decides(mid, "grace", True, "ok"))
        print("second decision:", await c.manager_decides(mid, "grace", False))
        await c.wait_for_status(mid, "paid")
        print("mid:", await c.get_claim(mid))

        await c.submit_claim(ClaimRequest(late, "ada", "grace", 2_000_00, "Laptop"))
        await c.wait_for_status(late, "awaiting-manager")
        await c.skip_manager_deadline(late)
        await c.wait_for_status(late, "awaiting-finance-director")
        print("late manager:", await c.manager_decides(late, "grace", True))
        print("director:", await c.finance_director_decides(late, "fiona", False, "too costly"))
        await c.wait_for_status(late, "rejected")
        print("late:", await c.get_claim(late))
    finally:
        await app.close()


if __name__ == "__main__":
    import sys

    asyncio.run(demo(sys.argv[1] if len(sys.argv) > 1 else "127.0.0.1:8801"))
