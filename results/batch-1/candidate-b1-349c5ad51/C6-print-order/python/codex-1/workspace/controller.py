"""Minimal command-line controller; run worker in a separate terminal."""
import argparse
import asyncio
import hashlib
import json
from dataclasses import asdict
from datetime import timedelta
from pathlib import Path

from dex import (AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions,
                 FlowAlreadyStartedError, IdReusePolicy, PullWorkerOptions,
                 Registry, StartFlowOptions, WorkerOptions, open_blob_cache)
from photo_order import Order, Photo, PhotoOrder, STATUS, SUMMARY


def parse_order(path: str) -> Order:
    raw = json.loads(Path(path).read_text())
    if not isinstance(raw, list) or not 1 <= len(raw) <= 200:
        raise ValueError("order file must be a JSON array of 1 to 200 photos")
    photos = []
    for item in raw:
        if not isinstance(item, dict) or set(item) != {"photo_id", "print_size", "paper_type"}:
            raise ValueError("each photo requires photo_id, print_size, and paper_type")
        if any(not isinstance(value, str) or not value.strip() for value in item.values()):
            raise ValueError("photo fields must be non-empty strings")
        photos.append(Photo(**item))
    return Order(photos)


async def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--server", default="127.0.0.1:8801")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("worker")
    start = sub.add_parser("start")
    start.add_argument("order_id")
    start.add_argument("file")
    read = sub.add_parser("read")
    read.add_argument("order_id")
    wait = sub.add_parser("wait")
    wait.add_argument("order_id")
    args = parser.parse_args()

    flow = PhotoOrder()
    registry = Registry([flow], allow_async_handlers=True)
    cache = open_blob_cache(BlobCacheConfig(".dex-blob-cache", 1 << 30))
    client = AsyncClient(registry, cache, ClientOptions(server_address=args.server))
    try:
        if args.command == "worker":
            worker = AsyncWorker(registry, cache, WorkerOptions(
                server_address=args.server,
                pull=PullWorkerOptions(max_concurrent_tasks=220),
                flow_definition_paths=("definitions/photo-order.json",)))
            task = asyncio.create_task(worker.start())
            try:
                await worker.wait_pull_registered(timeout=30)
                print("Worker registered", flush=True)
                await task
            finally:
                await worker.close()
                await task
        elif args.command == "start":
            order = parse_order(args.file)
            canonical = json.dumps(asdict(order), sort_keys=True, separators=(",", ":"))
            request_id = hashlib.sha256(canonical.encode()).hexdigest()
            try:
                run_id = await client.start_flow(flow, args.order_id, order, StartFlowOptions(
                    request_id=request_id, ignore_already_started=True,
                    id_reuse_policy=IdReusePolicy.DISALLOW))
            except FlowAlreadyStartedError as error:
                raise SystemExit("Order ID already belongs to a different request") from error
            print(json.dumps({"order_id": args.order_id, "run_id": run_id}))
        elif args.command == "wait":
            await client.wait_for_flow(args.order_id, timeout=timedelta(minutes=65))
            print("Order completed")
        else:
            values = await client.get_attributes(args.order_id, STATUS, SUMMARY)
            summary = values.get(SUMMARY)
            print(json.dumps({"status": values.get(STATUS) or "rendering",
                              "packing_summary": asdict(summary) if summary else None}, indent=2))
    finally:
        await client.close()
        cache.close()


if __name__ == "__main__":
    asyncio.run(main())
