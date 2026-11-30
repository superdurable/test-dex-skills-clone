"""Minimal trusted application boundary; wire actor IDs to real authentication in production."""
import asyncio
import hashlib
import json
import os
from dataclasses import asdict
from datetime import timedelta

from dex import (AsyncClient, AsyncWorker, AttributeMatch, BlobCacheConfig, ClientOptions,
                 FlowAlreadyStartedError, FlowNotActiveOrNotFoundError, IdReusePolicy,
                 LongPollTimeoutError, RequestTimeoutError, Registry, RPCInvokeOptions, StartFlowOptions,
                 WaitForAttributeOptions, WorkerOptions, open_blob_cache)
from expense_claim import Claim, ClaimState, Decision, ExpenseClaimFlow, REVISION, STATE


def flow_id(claim_number: str) -> str:
    return "expense-" + hashlib.sha256(claim_number.encode()).hexdigest()


class Controller:
    def __init__(self, client: AsyncClient, flow: ExpenseClaimFlow):
        self.client, self.flow = client, flow

    async def start_claim(self, claim: Claim) -> str:
        if (not claim.claim_number or not claim.employee or not claim.manager or
                not claim.finance_director or not claim.description or
                type(claim.amount_cents) is not int or claim.amount_cents <= 0):
            raise ValueError("invalid claim")
        identity = flow_id(claim.claim_number)
        request_id = hashlib.sha256(json.dumps(asdict(claim), sort_keys=True).encode()).hexdigest()
        try:
            await self.client.start_flow(self.flow, identity, claim, StartFlowOptions(
                request_id=request_id, ignore_already_started=True, id_reuse_policy=IdReusePolicy.DISALLOW))
        except FlowAlreadyStartedError as error:
            raise ValueError("claim number already exists with different claim details") from error
        return identity

    async def get_claim(self, claim_number: str) -> ClaimState | None:
        values = await self.client.get_attributes(flow_id(claim_number), STATE)
        return values.get(STATE)

    async def decide(self, claim_number: str, decision: Decision, timeout: float = 30) -> str:
        """Return accepted, not accepted, or pending (unknown within the caller's budget).

        Reuse request_id and identical decision when retrying an unknown result.
        """
        if not decision.request_id:
            raise ValueError("decision request_id is required")
        identity = flow_id(claim_number)
        async def resolve() -> str:
            try:
                queued = await self.client.invoke_rpc(self.flow.submit_decision, identity, decision,
                    options=RPCInvokeOptions(request_id=decision.request_id))
            except FlowNotActiveOrNotFoundError:
                queued = False
            while True:
                values = await self.client.get_attributes(identity, STATE, REVISION)
                state, revision = values.get(STATE), values.get(REVISION, 0)
                if state and state.decision and state.decision.request_id == decision.request_id:
                    return "accepted" if state.decision == decision else "not accepted"
                expected = "awaiting_manager" if decision.role == "manager" else "awaiting_finance_director"
                if not queued or state is None or state.status != expected:
                    return "not accepted"
                try:
                    await self.client.wait_for_attribute_match(identity, REVISION,
                        AttributeMatch.greater_than(revision),
                        options=WaitForAttributeOptions(request_timeout=timedelta(seconds=5)))
                except (LongPollTimeoutError, RequestTimeoutError, FlowNotActiveOrNotFoundError):
                    continue
        try:
            return await asyncio.wait_for(resolve(), timeout)
        except TimeoutError:
            return "pending"


async def run() -> None:
    flow = ExpenseClaimFlow()
    registry = Registry([flow], allow_async_handlers=True)
    cache = open_blob_cache(BlobCacheConfig(".dex-blob-cache", 1 << 28))
    address = os.environ.get("DEX_SERVER_ADDRESS", "localhost:8801")
    client = AsyncClient(registry, cache, ClientOptions(server_address=address))
    worker = AsyncWorker(registry, cache, WorkerOptions(server_address=address))
    task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        print("Worker ready; import Controller to start, decide, and read claims.", flush=True)
        await asyncio.Event().wait()
    finally:
        await worker.close()
        await task
        await client.close()
        cache.close()


if __name__ == "__main__":
    asyncio.run(run())
