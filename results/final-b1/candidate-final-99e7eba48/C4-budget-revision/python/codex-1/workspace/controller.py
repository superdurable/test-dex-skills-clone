"""Run one budget round against a local Dex server and print its retained report."""
import argparse
import asyncio
import json
import uuid
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict
from datetime import timedelta

from dex import (AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, IdReusePolicy,
                 PullWorkerOptions, Registry, StartFlowOptions, WorkerOptions, open_blob_cache)
from budget import Adjustment, BudgetRevisionRound, REPORT, RoundInput


def parse_request(path: str) -> RoundInput:
    with open(path, encoding="utf-8") as file:
        data = json.load(file)
    items = [Adjustment(**item) for item in data["adjustments"]]
    if any(not a.department.strip() for a in items) or len({a.department for a in items}) != len(items):
        raise ValueError("department names must be nonempty and unique")
    if len(items) > 100:
        raise ValueError("at most 100 departments are supported per round")
    return RoundInput(data["initial_balance"], items)


async def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input", help="JSON file with initial_balance and adjustments")
    parser.add_argument("--server", default="127.0.0.1:8801")
    parser.add_argument("--round-id", default=None, help="stable ID for this round")
    args = parser.parse_args()
    asyncio.get_running_loop().set_default_executor(ThreadPoolExecutor(max_workers=128))
    request = parse_request(args.input)
    flow_id = args.round_id or f"budget-round-{uuid.uuid4()}"
    flow = BudgetRevisionRound()
    registry = Registry([flow], allow_async_handlers=True)
    cache = open_blob_cache(BlobCacheConfig(".dex-blob-cache", 1 << 28))
    worker = AsyncWorker(registry, cache, WorkerOptions(server_address=args.server,
                         pull=PullWorkerOptions(max_concurrent_tasks=128)))
    client = AsyncClient(registry, cache, ClientOptions(server_address=args.server))
    task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        run_id = await client.start_flow(flow, flow_id, request, StartFlowOptions(
            request_id=f"start:{flow_id}", ignore_already_started=True,
            id_reuse_policy=IdReusePolicy.DISALLOW))
        print(f"Started flow {flow_id}, run {run_id}", flush=True)
        result = await client.wait_for_flow(flow_id, timedelta(hours=10))
        values = await client.get_attributes(flow_id, REPORT)
        report = values.get(REPORT)
        if report is None:
            raise RuntimeError(f"Round ended without a report: {result}")
        print(json.dumps(asdict(report), indent=2))
    finally:
        await worker.close()
        await task
        await client.close()
        cache.close()


if __name__ == "__main__":
    asyncio.run(main())
