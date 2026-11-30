import asyncio
import json
import sys
import uuid
from dataclasses import asdict
from datetime import timedelta

from dex import (AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, IdReusePolicy,
                 PullWorkerOptions, Registry, StartFlowOptions, WorkerOptions, open_blob_cache)
from budget import Adjustment, BudgetRevisionRound, OUTCOMES, BALANCE, REPORT, RoundInput

async def main() -> None:
    data = json.load(open(sys.argv[1])) if len(sys.argv) > 1 else {
        "initial_balance": 1000,
        "adjustments": [{"department": "Sales", "amount": 50},
                        {"department": "HR", "amount": -10, "obsolete": True},
                        {"department": "IT", "amount": 20, "fail_save": True},
                        {"department": "Legal", "amount": 30, "fail_open": True}]}
    adjustments = [Adjustment(**item) for item in data["adjustments"]]
    if any(not a.department.strip() for a in adjustments) or len({a.department for a in adjustments}) != len(adjustments):
        raise ValueError("department names must be nonempty and unique")
    flow = BudgetRevisionRound()
    registry = Registry([flow])
    cache = open_blob_cache(BlobCacheConfig(".dex-blob-cache", 1 << 28))
    worker = AsyncWorker(registry, cache, WorkerOptions(pull=PullWorkerOptions(max_concurrent_tasks=32)))
    client = AsyncClient(registry, cache, ClientOptions())
    worker_task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        flow_id = "budget-round-" + str(uuid.uuid4())
        await client.start_flow(flow, flow_id, RoundInput(data["initial_balance"], adjustments),
                                StartFlowOptions(id_reuse_policy=IdReusePolicy.DISALLOW, request_id=flow_id))
        print("Started", flow_id, flush=True)
        # There are no human actions: all approval services are fixed-result functions.
        await client.wait_for_flow(flow_id, timeout=timedelta(minutes=5))
        values = await client.get_attributes(flow_id, REPORT, OUTCOMES, BALANCE)
        report = values.get(REPORT)
        if report is None:
            raise RuntimeError("round ended without a report")
        print(json.dumps(asdict(report), indent=2))
    finally:
        await worker.close()
        await worker_task
        await client.close()
        cache.close()

if __name__ == "__main__":
    asyncio.run(main())
