"""Minimal controller: starts claims, triggers every user action, reads claim state."""

from __future__ import annotations

import asyncio
from dataclasses import asdict, dataclass

from dex import (
    AsyncClient, AsyncWorker, FlowNotActiveOrNotFoundError, RpcLockConflictError, BlobCacheConfig, ClientOptions, FlowAlreadyStartedError,
    IdReusePolicy, PullWorkerOptions, Registry, StartFlowOptions, WorkerOptions,
    open_blob_cache,
)

from .flow import (
    CLAIM, FINANCE_DIRECTOR, MANAGER, PAYMENT_ISSUE, PAYMENT_NUMBER, ClaimRequest,
    DecisionRequest, DecisionResult, ExpenseClaimFlow,
)
from .services import PayrollService


def flow_id_for(claim_number: str) -> str:
    return f"expense-claim-{claim_number}"


@dataclass(frozen=True)
class ClaimView:
    claim_number: str
    state: str  # PROCESSING, PENDING_MANAGER, PENDING_FINANCE_DIRECTOR, APPROVED, REJECTED, PAID
    awaiting: str  # who has to decide: manager, finance_director or none
    payment_number: str | None
    employee: str = ""
    amount_cents: int = 0
    decided_by_role: str | None = None
    decided_by: str | None = None
    comment: str = ""
    payment_issue: str | None = None


class ClaimController:
    def __init__(self, client: AsyncClient, flow: ExpenseClaimFlow) -> None:
        self.client = client
        self.flow = flow

    async def submit_claim(self, request: ClaimRequest) -> str:
        """Starts the claim. Repeating the call for the same claim number is harmless."""
        flow_id = flow_id_for(request.claim_number)
        try:
            await self.client.start_flow(
                self.flow, flow_id, request,
                StartFlowOptions(
                    request_id=flow_id, ignore_already_started=True,
                    id_reuse_policy=IdReusePolicy.DISALLOW,
                ),
            )
        except FlowAlreadyStartedError as error:
            raise ValueError(f"claim number {request.claim_number} is already in use") from error
        return flow_id

    async def decide(
        self, claim_number: str, role: str, actor: str, approve: bool, comment: str = ""
    ) -> DecisionResult:
        """accepted=False means this decision was NOT accepted; tell the person."""
        # A lock conflict means another decision is being recorded right now. Retry with
        # bounded backoff: the next attempt sees the committed outcome and is answered.
        for attempt in range(8):
            try:
                return await self.client.invoke_rpc(
                    self.flow.submit_claim_decision, flow_id_for(claim_number),
                    DecisionRequest(role, actor, approve, comment),
                )
            except FlowNotActiveOrNotFoundError:
                # The claim already finished (e.g. rejected) before this decision arrived.
                return DecisionResult(False, "claim is already closed; decision not accepted", "CLOSED")
            except RpcLockConflictError:
                await asyncio.sleep(0.05 * 2**attempt)
        return DecisionResult(False, "claim is busy; decision not accepted, try again", "UNKNOWN")

    async def manager_decides(self, claim_number: str, manager: str, approve: bool, comment: str = ""):
        return await self.decide(claim_number, MANAGER, manager, approve, comment)

    async def finance_director_decides(self, claim_number: str, director: str, approve: bool, comment: str = ""):
        return await self.decide(claim_number, FINANCE_DIRECTOR, director, approve, comment)

    async def retry_payment(self, claim_number: str) -> None:
        """For a payment that exhausted its automatic retries."""
        await self.client.invoke_rpc(self.flow.request_payment_retry, flow_id_for(claim_number))

    async def get_claim(self, claim_number: str) -> ClaimView:
        values = await self.client.get_attributes(
            flow_id_for(claim_number), CLAIM, PAYMENT_NUMBER, PAYMENT_ISSUE
        )
        claim = values.get(CLAIM)
        if claim is None:
            return ClaimView(claim_number, "PROCESSING", "none", None)
        payment = values.get(PAYMENT_NUMBER) or None
        decision = claim.decision
        return ClaimView(
            claim_number, "PAID" if payment else claim.status, claim.pending_decider, payment,
            claim.employee, claim.amount_cents,
            decision.role if decision else None, decision.actor if decision else None,
            decision.comment if decision else "",
            values.get(PAYMENT_ISSUE) or None,
        )


class Application:
    """Worker + Client in one process; use as `async with Application(addr) as app`."""

    def __init__(self, server_address: str, cache_dir: str = ".dex-blob-cache") -> None:
        self.flow = ExpenseClaimFlow(PayrollService())
        self.cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
        registry = Registry([self.flow], allow_async_handlers=True)
        self.worker = AsyncWorker(
            registry, self.cache,
            WorkerOptions(server_address=server_address, pull=PullWorkerOptions(max_concurrent_tasks=8)),
        )
        self.client = AsyncClient(registry, self.cache, ClientOptions(server_address=server_address))
        self.controller = ClaimController(self.client, self.flow)
        self._task: asyncio.Task | None = None

    async def __aenter__(self) -> "Application":
        self._task = asyncio.create_task(self.worker.start())
        await self.worker.wait_pull_registered(timeout=30)
        return self

    async def __aexit__(self, *exc) -> None:
        await self.worker.close()
        if self._task:
            await self._task
        await self.client.close()
        self.cache.close()


async def _main(argv: list[str]) -> None:
    import json
    import sys

    usage = ("usage: controller.py ADDRESS submit CLAIM EMPLOYEE MANAGER AMOUNT_USD DESC | "
             "manager CLAIM ACTOR approve|reject [COMMENT] | director CLAIM ACTOR approve|reject [COMMENT] | "
             "retry-payment CLAIM | show CLAIM | serve")
    if len(argv) < 2:
        sys.exit(usage)
    address, cmd, args = argv[0], argv[1], argv[2:]
    async with Application(address) as app:
        c = app.controller
        if cmd == "serve":
            await asyncio.Event().wait()
        elif cmd == "submit":
            claim, employee, manager, usd, desc = args
            print(await c.submit_claim(ClaimRequest(claim, employee, manager, round(float(usd) * 100), desc)))
        elif cmd in ("manager", "director"):
            claim, actor, verdict, *comment = args
            who = c.manager_decides if cmd == "manager" else c.finance_director_decides
            print(asdict(await who(claim, actor, verdict == "approve", " ".join(comment))))
        elif cmd == "retry-payment":
            await c.retry_payment(args[0])
        elif cmd == "show":
            print(json.dumps(asdict(await c.get_claim(args[0])), indent=2))
        else:
            sys.exit(usage)


if __name__ == "__main__":
    import sys

    asyncio.run(_main(sys.argv[1:]))
