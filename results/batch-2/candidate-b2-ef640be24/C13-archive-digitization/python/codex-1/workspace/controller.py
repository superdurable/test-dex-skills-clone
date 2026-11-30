"""Minimal CLI: worker, start, stop, and status for a digitization."""
import argparse
import asyncio
import hashlib
import json
from dataclasses import asdict

from dex import (AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, IdReusePolicy,
                 PullWorkerOptions, Registry, StartFlowOptions, WorkerOptions, open_blob_cache)
from digitization import Collection, DigitizationFlow, OCR, COLOR, STOP


def flow_id(customer: str, collection: str) -> str:
    key = json.dumps([customer, collection], ensure_ascii=False, separators=(",", ":"))
    return "digitization-" + hashlib.sha256(key.encode()).hexdigest()


async def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--server", default="localhost:8801")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("worker")
    for cmd in ("start", "stop", "status"):
        p = sub.add_parser(cmd)
        p.add_argument("customer")
        p.add_argument("collection")
        if cmd == "start":
            p.add_argument("boxes", type=int)
    args = parser.parse_args()
    flow = DigitizationFlow()
    registry = Registry([flow])
    cache = open_blob_cache(BlobCacheConfig(".dex-blob-cache", 1 << 28))
    client = AsyncClient(registry, cache, ClientOptions(server_address=args.server))
    worker = None
    task = None
    try:
        if args.command == "worker":
            worker = AsyncWorker(registry, cache, WorkerOptions(server_address=args.server, pull=PullWorkerOptions(max_concurrent_tasks=16, reserved_rpc_tasks=2)))
            task = asyncio.create_task(worker.start())
            await worker.wait_pull_registered(timeout=30)
            print("Worker ready", flush=True)
            await task
        else:
            if not args.customer.strip() or not args.collection.strip():
                parser.error("customer and collection must be nonempty")
            fid = flow_id(args.customer, args.collection)
            if args.command == "start":
                if not 1 <= args.boxes <= 2000:
                    parser.error("boxes must be between 1 and 2000")
                run_id = await client.start_flow(flow, fid, Collection(args.customer, args.collection, args.boxes), StartFlowOptions(id_reuse_policy=IdReusePolicy.DISALLOW, request_id=f"{fid}:{args.boxes}", ignore_already_started=True))
                print(json.dumps({"flow_id": fid, "run_id": run_id}))
            elif args.command == "stop":
                print(await client.invoke_rpc(flow.stop_digitization, fid))
            else:
                values = await client.get_attributes(fid, OCR, COLOR, STOP)
                ocr, color = values.get(OCR), values.get(COLOR)
                print(json.dumps({"flow_id": fid, "stop_requested": bool(values.get(STOP)), "ocr": asdict(ocr) if ocr else None, "color": asdict(color) if color else None}))
    finally:
        if worker is not None:
            await worker.close()
            if task is not None:
                await task
        await client.close()
        cache.close()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
