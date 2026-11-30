"""Minimal controller.

  controller.py worker                      run the Dex Worker (foreground)
  controller.py report <incident> <address> start the incident (the only user action)
  controller.py state <incident>            read location, provider, dispatched crews
  controller.py wait <incident> [seconds]   wait for the flow to close, then print state

DEX_SERVER_ADDRESS selects the Dex server (default 127.0.0.1:8801).
"""
import asyncio
import json
import os
import sys
from dataclasses import asdict
from datetime import timedelta

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, FlowTimeoutPolicy, PullWorkerOptions,
    Registry, StartFlowOptions, WorkerOptions, open_blob_cache,
)
from incident_flow import (
    DISPATCH_1, DISPATCH_2, LOCATION, STATIONS, STATUS, IncidentDispatchFlow, IncidentInput,
)

ADDRESS = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")
FLOW = IncidentDispatchFlow()
REGISTRY = Registry([FLOW], allow_async_handlers=True)
CACHE_ROOT = os.environ.get("BLOB_CACHE_DIR", ".dex-blob-cache")



def _cache_dir() -> str:
    # One cache directory per process: processes must not share a blob cache.
    path = f"{CACHE_ROOT}-{os.getpid()}"
    os.makedirs(path, exist_ok=True)
    return path


def flow_id(incident: str) -> str:
    return f"incident-{incident}"


async def run_worker() -> None:
    cache = open_blob_cache(BlobCacheConfig(_cache_dir(), 1 << 28))
    worker = AsyncWorker(REGISTRY, cache, WorkerOptions(
        server_address=ADDRESS, pull=PullWorkerOptions(max_concurrent_tasks=32)))
    task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        print("worker ready", flush=True)
        await task
    finally:
        await worker.close()
        cache.close()


async def with_client(fn):
    cache = open_blob_cache(BlobCacheConfig(_cache_dir(), 1 << 28))
    client = AsyncClient(REGISTRY, cache, ClientOptions(server_address=ADDRESS))
    try:
        return await fn(client)
    finally:
        await client.close()
        cache.close()


async def report(client: AsyncClient, incident: str, address: str) -> str:
    # Request id from the incident: a repeated report of the same incident joins the running dispatch.
    return await client.start_flow(
        FLOW, flow_id(incident), IncidentInput(incident, address),
        StartFlowOptions(timeout=timedelta(hours=6), timeout_policy=FlowTimeoutPolicy.FAIL,
                         request_id=f"report-{incident}", ignore_already_started=True))


async def state(client: AsyncClient, incident: str) -> dict:
    v = await client.get_attributes(flow_id(incident), STATUS, LOCATION, STATIONS, DISPATCH_1, DISPATCH_2)
    loc = v.get(LOCATION)
    return {
        "incident_number": incident,
        "status": v.get(STATUS) or "unknown",
        "location": asdict(loc) if loc else None,
        "location_provider": loc.provider if loc else None,
        "stations_asked": v.get(STATIONS) or [],
        "dispatched_crews": [asdict(c) for c in (v.get(DISPATCH_1), v.get(DISPATCH_2)) if c],
    }


async def main(argv: list[str]) -> None:
    cmd = argv[0] if argv else ""
    if cmd == "worker":
        await run_worker()
    elif cmd == "report":
        print(await with_client(lambda c: report(c, argv[1], argv[2])))
    elif cmd == "state":
        print(json.dumps(await with_client(lambda c: state(c, argv[1])), indent=2))
    elif cmd == "wait":
        async def w(c):
            r = await c.wait_for_flow(flow_id(argv[1]), timedelta(seconds=float(argv[2]) if len(argv) > 2 else 120))
            return {"flow_status": str(r.status), **await state(c, argv[1])}
        print(json.dumps(await with_client(w), indent=2))
    else:
        print(__doc__)
        sys.exit(2)


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1:]))
