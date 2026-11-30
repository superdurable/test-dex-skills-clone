"""Minimal local CLI. Run `worker` in one terminal and other commands in another."""
import argparse
import asyncio
import hashlib
import json
from dataclasses import asdict

from dex import (AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions,
                 FlowClosingError, FlowNotActiveOrNotFoundError, IdReusePolicy,
                 Registry, RpcLockConflictError, StartFlowOptions, WorkerOptions,
                 open_blob_cache)
from expense_flow import Claim, Decision, DecisionResult, ExpenseClaim, STATE


def claim_id(number: str) -> str:
    return "expense-" + hashlib.sha256(number.encode()).hexdigest()


async def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--server", default="localhost:8801")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("worker")
    start = commands.add_parser("start")
    start.add_argument("claim_number")
    start.add_argument("employee")
    start.add_argument("manager")
    start.add_argument("amount_cents", type=int)
    start.add_argument("description")
    for name in ("approve", "reject"):
        decision = commands.add_parser(name)
        decision.add_argument("claim_number")
        decision.add_argument("source", choices=("manager", "finance_director"))
        decision.add_argument("actor")
        decision.add_argument("--comment", default="")
    read = commands.add_parser("state")
    read.add_argument("claim_number")
    args = parser.parse_args()
    flow = ExpenseClaim()
    registry = Registry([flow], allow_async_handlers=True)
    cache = open_blob_cache(BlobCacheConfig(".dex-blob-cache", 1 << 28))
    client = AsyncClient(registry, cache, ClientOptions(server_address=args.server))
    try:
        if args.command == "worker":
            worker = AsyncWorker(registry, cache, WorkerOptions(server_address=args.server))
            task = asyncio.create_task(worker.start())
            try:
                await worker.wait_pull_registered(timeout=30)
                print("Worker ready", flush=True)
                await task
            finally:
                await worker.close()
                await task
        elif args.command == "start":
            if not all((args.claim_number.strip(), args.employee.strip(), args.manager.strip(), args.description.strip())) or args.amount_cents <= 0:
                parser.error("all claim fields must be nonempty and amount_cents must be positive")
            claim = Claim(args.claim_number, args.employee, args.manager, args.amount_cents, args.description)
            # This ID represents the entire start request, including all business facts.
            payload = json.dumps(asdict(claim), sort_keys=True, separators=(",", ":"))
            request_id = hashlib.sha256(payload.encode()).hexdigest()
            flow_id = claim_id(claim.claim_number)
            await client.start_flow(flow, flow_id, claim, StartFlowOptions(request_id=request_id, ignore_already_started=True, id_reuse_policy=IdReusePolicy.DISALLOW))
            print(json.dumps({"flow_id": flow_id}))
        elif args.command == "state":
            values = await client.get_attributes(claim_id(args.claim_number), STATE)
            state = values.get(STATE)
            print(json.dumps(asdict(state) if state else {"status": "initializing"}))
        else:
            decision = Decision(args.actor, args.source, args.command == "approve", args.comment)
            for attempt in range(8):
                try:
                    result = await client.invoke_rpc(flow.decide_claim, claim_id(args.claim_number), decision)
                    break
                except RpcLockConflictError:
                    if attempt == 7:
                        raise
                    await asyncio.sleep(0.05 * (attempt + 1))
                except (FlowClosingError, FlowNotActiveOrNotFoundError):
                    result = DecisionResult(False, "claim is closed or unavailable; read state to reconcile")
                    break
            print(json.dumps(asdict(result)))
    finally:
        await client.close()
        cache.close()


if __name__ == "__main__":
    asyncio.run(main())
