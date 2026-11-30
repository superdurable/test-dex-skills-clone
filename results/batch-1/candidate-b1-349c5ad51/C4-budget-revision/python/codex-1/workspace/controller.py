"""Run a sample round with a local Worker and print its retained report."""
import asyncio
from dataclasses import asdict
import json
import os
import uuid
from datetime import timedelta

from dex import (AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, IdReusePolicy,
                 PullWorkerOptions, Registry, StartFlowOptions, WorkerOptions, open_blob_cache)
from budget_round import Adjustment, BudgetRound, REPORT, RoundInput


async def main() -> None:
    address = os.environ.get('DEX_ADDRESS', '127.0.0.1:8801')
    flow = BudgetRound()
    registry = Registry([flow])
    cache = open_blob_cache(BlobCacheConfig('.dex-blob-cache', 1 << 28))
    worker = AsyncWorker(registry, cache, WorkerOptions(server_address=address,
                         pull=PullWorkerOptions(max_concurrent_tasks=32)))
    client = AsyncClient(registry, cache, ClientOptions(server_address=address))
    task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        flow_id = 'budget-round-' + str(uuid.uuid4())
        request = RoundInput(100_000, [Adjustment('Sales', 1200),
            Adjustment('Operations', 500, fail_open=True),
            Adjustment('Legal', 200, obsolete=True),
            Adjustment('Research', 300, fail_save=True),
            Adjustment('Finance', -100)])
        await client.start_flow(flow, flow_id, request, StartFlowOptions(
            request_id=flow_id, ignore_already_started=True, id_reuse_policy=IdReusePolicy.DISALLOW))
        await client.wait_for_flow(flow_id, timeout=timedelta(seconds=60))
        values = await client.get_attributes(flow_id, REPORT)
        report = values.get(REPORT)
        if report is None:
            raise RuntimeError('Round ended without a report; inspect its Dex history')
        print(json.dumps({'flow_id': flow_id, 'report': asdict(report)}, indent=2))
    finally:
        await worker.close()
        await task
        await client.close()
        cache.close()


if __name__ == '__main__':
    asyncio.run(main())
