"""Run a worker and demonstrate the sole user action: start an incident."""
import argparse
import asyncio
import hashlib
import json
from dataclasses import asdict
from datetime import timedelta

from dex import (AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, IdReusePolicy,
                 PullWorkerOptions, Registry, StartFlowOptions, WorkerOptions, open_blob_cache)
from dispatch_flow import AmbulanceIncident, Incident, LOCATION, DISPATCHED, STATUS, DISPATCH_ONE, DISPATCH_TWO


async def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument('incident_number')
    parser.add_argument('address')
    parser.add_argument('--server', default='127.0.0.1:8801')
    args = parser.parse_args()
    incident = Incident(args.incident_number, args.address)
    if not incident.number.strip() or not incident.address.strip():
        parser.error('incident number and address must be nonempty')
    flow_id = 'incident-' + hashlib.sha256(incident.number.encode()).hexdigest()
    request_id = hashlib.sha256(json.dumps(asdict(incident), sort_keys=True).encode()).hexdigest()
    flow = AmbulanceIncident()
    registry = Registry([flow], allow_async_handlers=True)
    cache = open_blob_cache(BlobCacheConfig('.dex-cache', 1 << 28))
    worker = AsyncWorker(registry, cache, WorkerOptions(server_address=args.server,
                         pull=PullWorkerOptions(max_concurrent_tasks=16)))
    client = AsyncClient(registry, cache, ClientOptions(server_address=args.server))
    worker_task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        run_id = await client.start_flow(flow, flow_id, incident, StartFlowOptions(
            request_id=request_id, ignore_already_started=True, id_reuse_policy=IdReusePolicy.DISALLOW))
        print(f'Flow ID: {flow_id}\nRun ID: {run_id}', flush=True)
        await client.wait_for_flow(flow_id, timedelta(minutes=30))
        values = await client.get_attributes(flow_id, LOCATION, DISPATCHED, STATUS, DISPATCH_ONE, DISPATCH_TWO)
        location = values.get(LOCATION)
        print(json.dumps({'status': values.get(STATUS),
                          'location': asdict(location) if location else None,
                          'dispatched': [asdict(c) for c in (values.get(DISPATCHED) or [c for c in (values.get(DISPATCH_ONE), values.get(DISPATCH_TWO)) if c])]}, indent=2))
    finally:
        await worker.close()
        await worker_task
        await client.close()
        cache.close()


if __name__ == '__main__':
    asyncio.run(main())
