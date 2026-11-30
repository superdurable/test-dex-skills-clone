"""Minimal local controller. Keep the worker running to process orders."""
import argparse
import asyncio
import json
from dataclasses import asdict
from datetime import timedelta

from dex import (AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions,
                 FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError,
                 IdReusePolicy, Registry, StartFlowOptions, WorkerOptions, open_blob_cache)
from purchase_order import OUTCOME, PurchaseOrder, PurchaseOrderFlow

FLOW = PurchaseOrderFlow()


async def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["worker", "start", "confirm", "decline", "cancel", "state"])
    parser.add_argument("order_id", nargs="?")
    parser.add_argument("--supplier", default="")
    parser.add_argument("--goods", default="")
    parser.add_argument("--note", default="")
    parser.add_argument("--request-id", default="")
    parser.add_argument("--server", default="127.0.0.1:8801")
    args = parser.parse_args()
    if args.action != "worker" and not args.order_id:
        parser.error("order_id is required")
    registry = Registry([FLOW], allow_async_handlers=True)
    cache = open_blob_cache(BlobCacheConfig(".dex-blob-cache", 1 << 28))
    client = AsyncClient(registry, cache, ClientOptions(server_address=args.server))
    try:
        if args.action == "worker":
            worker = AsyncWorker(registry, cache, WorkerOptions(server_address=args.server))
            task = asyncio.create_task(worker.start())
            try:
                await worker.wait_pull_registered(timeout=30)
                print("Worker ready", flush=True)
                await task
            finally:
                await worker.close()
                await task
        elif args.action == "start":
            if not args.supplier or not args.goods or not args.request_id:
                parser.error("start requires --supplier, --goods and a stable --request-id")
            try:
                run_id = await client.start_flow(FLOW, args.order_id,
                    PurchaseOrder(args.order_id, args.supplier, args.goods),
                    StartFlowOptions(request_id=args.request_id, ignore_already_started=True,
                                     id_reuse_policy=IdReusePolicy.DISALLOW))
                print(json.dumps({"order_id": args.order_id, "run_id": run_id}))
            except FlowAlreadyStartedError:
                print("Order ID already belongs to another start request")
                raise
        elif args.action == "state":
            values = await client.get_attributes(args.order_id, OUTCOME)
            outcome = values.get(OUTCOME)
            print(json.dumps(asdict(outcome) if outcome else {"status": "waiting"}))
        else:
            try:
                if args.action == "confirm":
                    result = await client.invoke_rpc(FLOW.confirm_order, args.order_id, args.note)
                elif args.action == "decline":
                    result = await client.invoke_rpc(FLOW.decline_order, args.order_id, args.note)
                else:
                    result = await client.invoke_rpc(FLOW.cancel_order, args.order_id)
                print(json.dumps({"submitted": result is not False, "detail": "Read state for the winning outcome."}))
            except (FlowNotActiveOrNotFoundError, FlowClosingError):
                values = await client.get_attributes(args.order_id, OUTCOME)
                outcome = values.get(OUTCOME)
                print(json.dumps({"submitted": False, "outcome": asdict(outcome) if outcome else None}))
    finally:
        await client.close()
        cache.close()


if __name__ == "__main__":
    asyncio.run(main())
