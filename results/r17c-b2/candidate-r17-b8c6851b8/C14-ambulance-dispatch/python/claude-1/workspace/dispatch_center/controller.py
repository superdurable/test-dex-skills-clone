"""Minimal controller: start an incident, read its state, wait for the result.

  python -m dispatch_center.controller start INCIDENT_NUMBER "ADDRESS"
  python -m dispatch_center.controller state INCIDENT_NUMBER
  python -m dispatch_center.controller wait  INCIDENT_NUMBER [timeout_s]
  python -m dispatch_center.controller run   INCIDENT_NUMBER "ADDRESS"   # start + wait + state
"""
from __future__ import annotations

import asyncio
import dataclasses
import json
import sys
from datetime import timedelta

from dex import (
    AsyncClient, BlobCacheConfig, ClientOptions, LongPollTimeoutError,
    StartFlowOptions, open_blob_cache,
)

from . import flow as f
from .app import FLOW, new_registry, server_address


def _client() -> tuple[AsyncClient, object]:
    import os
    cache = open_blob_cache(BlobCacheConfig(os.environ.get("DEX_BLOB_CACHE_DIR", ".dex-blob-cache-client"), 1 << 28))
    return AsyncClient(new_registry(), cache, ClientOptions(server_address=server_address())), cache


async def start_incident(client: AsyncClient, incident: str, address: str) -> str:
    # Flow ID = incident number; request ID derived from it so a repeated start
    # of the same incident is recognised and ignored.
    return await client.start_flow(
        FLOW, incident, f.IncidentInput(incident, address),
        StartFlowOptions(
            timeout=timedelta(hours=2),
            request_id=f"incident-start-{incident}",
            ignore_already_started=True,
        ),
    )


async def read_state(client: AsyncClient, incident: str) -> dict:
    v = await client.get_attributes(
        incident, f.STATUS, f.LOCATION, f.DISPATCH_0, f.DISPATCH_1, f.FAILURE
    )
    loc = v.get(f.LOCATION)
    crews = [c for c in (v.get(f.DISPATCH_0), v.get(f.DISPATCH_1)) if c is not None]
    return {
        "incident_number": incident,
        "status": v.get(f.STATUS, "unknown"),
        "location": dataclasses.asdict(loc) if loc else None,
        "location_provider": loc.provider if loc else None,
        "dispatched_crews": [dataclasses.asdict(c) for c in crews],
        "failure": v.get(f.FAILURE),
    }


async def main_async(argv: list[str]) -> None:
    cmd = argv[0]
    client, cache = _client()
    try:
        if cmd in ("start", "run"):
            print("run id:", await start_incident(client, argv[1], argv[2]))
        if cmd in ("wait", "run"):
            limit = float(argv[3] if cmd == "run" and len(argv) > 3 else (argv[2] if cmd == "wait" and len(argv) > 2 else 900))
            loop = asyncio.get_running_loop()
            end = loop.time() + limit
            while loop.time() < end:
                try:
                    r = await client.wait_for_flow(argv[1], timedelta(seconds=30))
                    print("flow result:", r)
                    break
                except LongPollTimeoutError:
                    continue
        print(json.dumps(await read_state(client, argv[1]), indent=2))
    finally:
        await client.close()
        cache.close()


def main() -> None:
    asyncio.run(main_async(sys.argv[1:]))


if __name__ == "__main__":
    main()
