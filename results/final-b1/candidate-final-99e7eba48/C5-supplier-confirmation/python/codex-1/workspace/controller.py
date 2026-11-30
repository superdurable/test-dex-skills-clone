"""Minimal CLI and Worker for the purchase order Flow."""
import argparse
import asyncio
import json
from dataclasses import asdict

from dex import (AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions,
                 FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError,
                 IdReusePolicy, PullWorkerOptions, Registry, StartFlowOptions,
                 WorkerOptions, open_blob_cache)
from purchase_order import OUTCOME, PurchaseOrder, PurchaseOrderFlow


async def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--server", default="127.0.0.1:8801")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("worker")
    start = sub.add_parser("start")
    start.add_argument("order_id")
    start.add_argument("supplier")
    start.add_argument("goods")
    start.add_argument("--request-id", required=True)
    for command in ("confirm", "decline"):
        action = sub.add_parser(command)
        action.add_argument("order_id")
        action.add_argument("note")
    for command in ("cancel", "read"):
        action = sub.add_parser(command)
        action.add_argument("order_id")
    args = parser.parse_args()
    flow = PurchaseOrderFlow()
    registry = Registry([flow])
    cache = open_blob_cache(BlobCacheConfig(".dex-blob-cache", 1 << 28))
    client = AsyncClient(registry, cache, ClientOptions(server_address=args.server))
    try:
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
            try:
                run = await client.start_flow(flow, args.order_id, PurchaseOrder(args.order_id, args.supplier, args.goods), StartFlowOptions(request_id=args.request_id, ignore_already_started=True, id_reuse_policy=IdReusePolicy.DISALLOW))
                print(json.dumps({"order_id": args.order_id, "run_id": run}))
            except FlowAlreadyStartedError:
                print(json.dumps({"error": "order ID already exists"}))
        elif args.command == "read":
            values = await client.get_attributes(args.order_id, OUTCOME)
            outcome = values.get(OUTCOME)
            print(json.dumps(asdict(outcome) if outcome else {"status": "waiting"}))
        else:
            method = {"confirm": flow.confirm_order, "decline": flow.decline_order, "cancel": flow.cancel_order}[args.command]
            try:
                if args.command == "cancel":
                    result = await client.invoke_rpc(method, args.order_id)
                else:
                    result = await client.invoke_rpc(method, args.order_id, args.note)
                print(json.dumps({"accepted_for_processing": result}))
            except (FlowNotActiveOrNotFoundError, FlowClosingError):
                values = await client.get_attributes(args.order_id, OUTCOME)
                outcome = values.get(OUTCOME)
                print(json.dumps({"accepted_for_processing": False, "outcome": asdict(outcome) if outcome else None}))
    finally:
        await client.close()
        cache.close()


if __name__ == "__main__":
    asyncio.run(main())
