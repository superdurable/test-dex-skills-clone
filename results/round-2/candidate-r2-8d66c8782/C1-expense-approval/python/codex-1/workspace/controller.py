"""Minimal programmatic controller; run a Worker while using its methods."""
import asyncio
import hashlib
import json
from dataclasses import asdict

from dex import (AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions,
                 FlowNotActiveOrNotFoundError, FlowClosingError, IdReusePolicy,
                 PullWorkerOptions, Registry, RpcLockConflictError, StartFlowOptions,
                 WorkerOptions, open_blob_cache)
from expense import Claim, Decision, DecisionResult, ExpenseClaimFlow, STATE


class Controller:
    def __init__(self, address: str = "127.0.0.1:8801"):
        self.flow = ExpenseClaimFlow()
        self.cache = open_blob_cache(BlobCacheConfig(".dex-blob-cache", 1 << 28))
        registry = Registry([self.flow], allow_async_handlers=True)
        self.client = AsyncClient(registry, self.cache, ClientOptions(server_address=address))
        self.worker = AsyncWorker(registry, self.cache, WorkerOptions(
            server_address=address, pull=PullWorkerOptions(max_concurrent_tasks=8)))
        self.task = None

    async def open(self):
        self.task = asyncio.create_task(self.worker.start())
        await self.worker.wait_pull_registered(timeout=30)
        return self

    async def close(self):
        await self.worker.close()
        if self.task is not None:
            await self.task
        await self.client.close()
        self.cache.close()

    @staticmethod
    def flow_id(claim_number: str) -> str:
        return "expense-" + hashlib.sha256(claim_number.encode()).hexdigest()

    async def start(self, claim: Claim) -> str:
        if (not claim.claim_number or not claim.employee or not claim.manager or
            not claim.finance_director or type(claim.amount_cents) is not int or
            claim.amount_cents <= 0 or not claim.description.strip()):
            raise ValueError("A claim needs identifiers, description, and a positive integer amount in cents")
        claim_id = self.flow_id(claim.claim_number)
        request_id = hashlib.sha256(json.dumps(asdict(claim), sort_keys=True).encode()).hexdigest()
        await self.client.start_flow(self.flow, claim_id, claim, StartFlowOptions(
            request_id=request_id, ignore_already_started=True, id_reuse_policy=IdReusePolicy.DISALLOW))
        return claim_id

    async def decide(self, claim_number: str, decision: Decision) -> DecisionResult:
        for attempt in range(10):
            try:
                return await self.client.invoke_rpc(self.flow.decide_claim, self.flow_id(claim_number), decision)
            except RpcLockConflictError:
                if attempt == 9:
                    raise
                await asyncio.sleep(0.05 * (attempt + 1))
            except (FlowNotActiveOrNotFoundError, FlowClosingError):
                state = await self.state(claim_number)
                return DecisionResult(False, "Decision not accepted: claim is closed" if state else "Claim not found")
        raise RuntimeError("unreachable")

    async def state(self, claim_number: str):
        values = await self.client.get_attributes(self.flow_id(claim_number), STATE)
        return values.get(STATE)
