"""Minimal application boundary; supply authenticated identities in a real host."""
import asyncio
from datetime import datetime, timedelta, timezone
import hashlib

from dex import (AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions,
                 FlowNotActiveOrNotFoundError, IdReusePolicy, PullWorkerOptions,
                 Registry, RPCInvokeOptions, RpcLockConflictError, StartFlowOptions,
                 WorkerOptions, open_blob_cache)
from expense import Claim, ClaimState, Decision, DecisionResult, ExpenseClaim, STATE, effective_state


def flow_id(claim_number: str) -> str:
    return "expense-" + hashlib.sha256(claim_number.encode()).hexdigest()


class Controller:
    def __init__(self, server_address: str = "127.0.0.1:8801"):
        self.flow = ExpenseClaim()
        self.cache = open_blob_cache(BlobCacheConfig(".dex-blob-cache", 1 << 28))
        self.registry = Registry([self.flow], allow_async_handlers=True)
        self.worker = AsyncWorker(self.registry, self.cache, WorkerOptions(server_address=server_address, pull=PullWorkerOptions(max_concurrent_tasks=8)))
        self.client = AsyncClient(self.registry, self.cache, ClientOptions(server_address=server_address))
        self.task = None

    async def start(self):
        self.task = asyncio.create_task(self.worker.start())
        await self.worker.wait_pull_registered(timeout=30)

    async def close(self):
        await self.worker.close()
        if self.task is not None:
            await self.task
        await self.client.close()
        self.cache.close()

    async def submit_claim(self, claim_number: str, employee: str, manager: str,
                           finance_director: str, amount_cents: int, description: str,
                           request_id: str) -> str:
        if not all((claim_number, employee, manager, finance_director, description, request_id)) or type(amount_cents) is not int or amount_cents <= 0:
            raise ValueError("Provide all claim fields and a positive integer amount in cents")
        claim = Claim(claim_number, employee, manager, finance_director, amount_cents, description,
                      (datetime.now(timezone.utc) + timedelta(days=3)).isoformat())
        state = ClaimState(claim, "approved" if amount_cents <= 50000 else "manager", "automatic" if amount_cents <= 50000 else "")
        options = StartFlowOptions(request_id="submit-" + request_id, ignore_already_started=True,
                                   id_reuse_policy=IdReusePolicy.DISALLOW).with_attribute(STATE, state)
        identity = flow_id(claim_number)
        await self.client.start_flow(self.flow, identity, None, options)
        return identity

    async def decide(self, claim_number: str, actor: str, source: str, approve: bool,
                     request_id: str, comment: str = "") -> DecisionResult:
        if source not in ("manager", "finance_director") or type(approve) is not bool or not actor or not request_id:
            raise ValueError("Invalid decision")
        identity = flow_id(claim_number)
        options = RPCInvokeOptions(request_id="decision-" + request_id)
        for attempt in range(8):
            try:
                return await self.client.invoke_rpc(self.flow.decide_claim, identity, Decision(actor, source, approve, comment), options=options)
            except RpcLockConflictError:
                if attempt == 7:
                    raise
                await asyncio.sleep(0.05 * (attempt + 1))
            except FlowNotActiveOrNotFoundError:
                state = await self.get_claim(claim_number)
                if state is None:
                    raise
                return DecisionResult(False, "Claim already decided")
        raise AssertionError("unreachable")

    async def get_claim(self, claim_number: str) -> ClaimState | None:
        values = await self.client.get_attributes(flow_id(claim_number), STATE)
        state = values.get(STATE)
        return effective_state(state) if state else None
