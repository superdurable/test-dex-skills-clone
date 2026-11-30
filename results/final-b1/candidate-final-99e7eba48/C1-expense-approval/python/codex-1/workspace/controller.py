import argparse
import asyncio
import json
from dataclasses import asdict
from datetime import timedelta

from dex import (AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, FlowClosingError,
                 FlowNotActiveOrNotFoundError, IdReusePolicy, PullWorkerOptions, Registry,
                 RpcLockConflictError, StartFlowOptions, WorkerOptions, open_blob_cache)
from claim_flow import Claim, Decision, ExpenseClaimFlow, STATE

flow = ExpenseClaimFlow()

class Controller:
    def __init__(self, client: AsyncClient):
        self.client = client
    async def start(self, claim: Claim, request_id: str):
        if not all((claim.claim_number.strip(), claim.employee.strip(), claim.manager.strip(), claim.finance_director.strip(), claim.description.strip(), request_id.strip())) or type(claim.amount_cents) is not int or claim.amount_cents <= 0:
            raise ValueError("all fields are required and amount_cents must be a positive integer")
        return await self.client.start_flow(flow, claim.claim_number, claim, StartFlowOptions(request_id=request_id, ignore_already_started=True, id_reuse_policy=IdReusePolicy.DISALLOW))
    async def decide(self, claim_number: str, decision: Decision):
        for attempt in range(20):
            try:
                return await self.client.invoke_rpc(flow.decide_claim, claim_number, decision)
            except RpcLockConflictError:
                if attempt == 19:
                    raise
                await asyncio.sleep(0.05 * (attempt + 1))
            except (FlowClosingError, FlowNotActiveOrNotFoundError):
                return "not accepted"
    async def read(self, claim_number: str):
        values = await self.client.get_attributes(claim_number, STATE)
        return values.get(STATE)

async def main():
    p = argparse.ArgumentParser(description="Local expense claim controller")
    p.add_argument("--server", default="127.0.0.1:8801")
    sub = p.add_subparsers(dest="command", required=True)
    sub.add_parser("worker")
    start = sub.add_parser("start")
    for name in ("claim-number", "employee", "manager", "finance-director", "description", "request-id"):
        start.add_argument("--" + name, required=True)
    start.add_argument("--amount-cents", type=int, required=True)
    decide = sub.add_parser("decide")
    decide.add_argument("claim_number")
    decide.add_argument("--actor", required=True)
    decide.add_argument("--source", required=True, choices=("manager", "finance_director"))
    decide.add_argument("--decision", required=True, choices=("approve", "reject"))
    decide.add_argument("--comment", default="")
    read = sub.add_parser("read")
    read.add_argument("claim_number")
    args = p.parse_args()
    cache = open_blob_cache(BlobCacheConfig(".blob-cache", 1 << 28))
    registry = Registry([flow], allow_async_handlers=True)
    client = AsyncClient(registry, cache, ClientOptions(server_address=args.server))
    try:
        ctl = Controller(client)
        if args.command == "worker":
            worker = AsyncWorker(registry, cache, WorkerOptions(server_address=args.server, pull=PullWorkerOptions(max_concurrent_tasks=8)))
            task = asyncio.create_task(worker.start())
            try:
                await worker.wait_pull_registered(timeout=30)
                print("Worker registered", flush=True)
                await task
            finally:
                await worker.close()
                await task
        elif args.command == "start":
            claim = Claim(args.claim_number, args.employee, args.manager, args.finance_director, args.amount_cents, args.description)
            print(await ctl.start(claim, args.request_id))
        elif args.command == "decide":
            print(await ctl.decide(args.claim_number, Decision(args.actor, args.source, args.decision == "approve", args.comment)))
        else:
            state = await ctl.read(args.claim_number)
            print(json.dumps(asdict(state) if state else {"status": "initializing"}, indent=2))
    finally:
        await client.close()
        cache.close()

if __name__ == "__main__":
    asyncio.run(main())
