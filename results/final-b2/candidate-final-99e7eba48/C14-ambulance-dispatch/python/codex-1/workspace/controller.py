"""Minimal local dispatcher controller: start an incident and read its result."""
import argparse
import asyncio
import json
from dataclasses import asdict, is_dataclass
from datetime import timedelta

from dex import (AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, IdReusePolicy,
                 Registry, StartFlowOptions, WorkerOptions, open_blob_cache)
from ambulance import AmbulanceDispatch, Incident, LOCATION, CREWS, DISPATCHED, STATUS

async def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("incident_number")
    parser.add_argument("address")
    parser.add_argument("--server", default="127.0.0.1:8801")
    args = parser.parse_args()
    if not args.incident_number.strip() or not args.address.strip():
        parser.error("incident number and address must be nonempty")
    flow = AmbulanceDispatch()
    registry = Registry([flow], allow_async_handlers=True)
    cache = open_blob_cache(BlobCacheConfig(".dex-blob-cache", 1 << 28))
    worker = AsyncWorker(registry, cache, WorkerOptions(server_address=args.server))
    client = AsyncClient(registry, cache, ClientOptions(server_address=args.server))
    task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        flow_id = "incident-" + args.incident_number
        run_id = await client.start_flow(flow, flow_id, Incident(args.incident_number, args.address),
            StartFlowOptions(id_reuse_policy=IdReusePolicy.DISALLOW, request_id="start:" + args.incident_number))
        print(f"Started {flow_id}, run {run_id}", flush=True)
        result = await client.wait_for_flow(flow_id, timedelta(minutes=25))
        values = await client.get_attributes(flow_id, LOCATION, CREWS, DISPATCHED, STATUS)
        def encode(value):
            if is_dataclass(value):
                return asdict(value)
            raise TypeError(type(value).__name__)
        print(json.dumps({"flow_status": str(result.status), "status": values.get(STATUS),
                          "location": values.get(LOCATION), "selected_crews": values.get(CREWS),
                          "dispatched_crews": values.get(DISPATCHED)}, default=encode, indent=2))
    finally:
        await worker.close()
        await task
        await client.close()
        cache.close()

if __name__ == "__main__":
    asyncio.run(main())
