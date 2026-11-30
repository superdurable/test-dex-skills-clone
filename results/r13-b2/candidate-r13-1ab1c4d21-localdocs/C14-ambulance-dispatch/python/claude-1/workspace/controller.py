"""Minimal controller: serve (Worker), start, status, wait.

  controller.py --dex-address HOST:PORT serve
  controller.py --dex-address HOST:PORT start INCIDENT_NUMBER "ADDRESS"
  controller.py --dex-address HOST:PORT status INCIDENT_NUMBER
  controller.py --dex-address HOST:PORT wait INCIDENT_NUMBER [seconds]
"""
import argparse
import asyncio
import json
from dataclasses import asdict
from datetime import timedelta

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, FlowAlreadyStartedError,
    PullWorkerOptions, Registry, StartFlowOptions, WorkerOptions, open_blob_cache,
)
from dispatch_app.flow import (
    CREWS_ANSWERED, DISPATCHED, INCIDENT_FLOW, LOCATION, STATIONS, STATUS, IncidentRequest,
)


def flow_id(incident_number: str) -> str:
    return f"incident-{incident_number}"


async def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dex-address", default="127.0.0.1:8801")
    ap.add_argument("--cache-dir", default=".dex-blob-cache")
    ap.add_argument("cmd", choices=["serve", "start", "status", "wait"])
    ap.add_argument("args", nargs="*")
    a = ap.parse_args()

    cache = open_blob_cache(BlobCacheConfig(a.cache_dir, 1 << 28))
    registry = Registry([INCIDENT_FLOW], allow_async_handlers=True)
    client = AsyncClient(registry, cache, ClientOptions(server_address=a.dex_address))
    try:
        if a.cmd == "serve":
            worker = AsyncWorker(registry, cache, WorkerOptions(
                server_address=a.dex_address,
                pull=PullWorkerOptions(max_concurrent_tasks=32)))
            task = asyncio.create_task(worker.start())
            try:
                await worker.wait_pull_registered(timeout=30)
                print("worker ready", flush=True)
                await task
            finally:
                await worker.close()
                await task
        elif a.cmd == "start":
            num, address = a.args[0], a.args[1]
            try:
                # Flow ID = incident number; the same number never starts twice.
                await client.start_flow(INCIDENT_FLOW, flow_id(num),
                                        IncidentRequest(num, address),
                                        StartFlowOptions(request_id=f"start-{num}", ignore_already_started=True))
            except FlowAlreadyStartedError:
                pass
            print("started", flow_id(num))
        elif a.cmd == "status":
            v = await client.get_attributes(flow_id(a.args[0]), STATUS, LOCATION, STATIONS,
                                            CREWS_ANSWERED, DISPATCHED)
            print(json.dumps({
                "incident": a.args[0],
                "status": v.get(STATUS, "unknown"),
                "location_used": _d(v.get(LOCATION)),
                "stations_asked": v.get(STATIONS),
                "crews_answered": [_d(c) for c in (v.get(CREWS_ANSWERED) or [])],
                "crews_dispatched": [_d(c) for c in (v.get(DISPATCHED) or [])],
            }, indent=2))
        elif a.cmd == "wait":
            secs = float(a.args[1]) if len(a.args) > 1 else 600
            r = await client.wait_for_flow(flow_id(a.args[0]), timedelta(seconds=secs))
            print(r.status)
    finally:
        await client.close()
        cache.close()


def _d(x):
    return asdict(x) if x is not None else None


if __name__ == "__main__":
    asyncio.run(main())
