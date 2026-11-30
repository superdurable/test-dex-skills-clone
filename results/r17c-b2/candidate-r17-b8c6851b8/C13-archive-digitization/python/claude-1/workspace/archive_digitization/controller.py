"""Minimal controller (CLI).

  python -m archive_digitization.controller start  <collection_id> <box_count>
  python -m archive_digitization.controller stop    <collection_id> [all|ocr|color]
  python -m archive_digitization.controller status  <collection_id>

Every command prints JSON. `status` reports, per kind, boxes done and whether
it stopped early.
"""
import asyncio
import json
import os
import sys

from dex import (
    AsyncClient, BlobCacheConfig, ClientOptions, FlowAlreadyStartedError,
    FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError,
    IdReusePolicy, Registry, StartFlowOptions, open_blob_cache,
)

from .flow import (
    BOX_COUNT, COLOR_DONE, COLOR_STATE, OCR_DONE, OCR_STATE,
    DigitizationFlow, DigitizationRequest, StopRequest,
)

SERVER = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")
BLOB_DIR = os.environ.get("DEX_BLOB_CACHE_DIR", ".dex-blob-cache")


def flow_id(collection_id: str) -> str:
    return f"digitization-{collection_id}"


async def start(client: AsyncClient, flow: DigitizationFlow, cid: str, boxes: int) -> dict:
    opts = StartFlowOptions(
        request_id=f"start-{cid}", ignore_already_started=True,
        id_reuse_policy=IdReusePolicy.DISALLOW,
    )
    try:
        run_id = await client.start_flow(flow, flow_id(cid), DigitizationRequest(cid, boxes), opts)
    except FlowAlreadyStartedError:
        return {"error": "already started", "collection_id": cid}
    return {"collection_id": cid, "run_id": run_id, "started": True}


async def stop(client: AsyncClient, flow: DigitizationFlow, cid: str, kind: str) -> dict:
    if kind not in ("all", "ocr", "color"):
        return {"error": "kind must be all, ocr or color"}
    try:
        await client.invoke_rpc(flow.stop_digitization, flow_id(cid), StopRequest(kind))
    except (FlowNotActiveOrNotFoundError, FlowClosingError, FlowNotFoundError):
        return {"collection_id": cid, "stop_requested": False, "note": "digitization is not running"}
    return {"collection_id": cid, "stop_requested": True, "kind": kind}


async def status(client: AsyncClient, cid: str) -> dict:
    try:
        v = await client.get_attributes(
            flow_id(cid), BOX_COUNT, OCR_DONE, COLOR_DONE, OCR_STATE, COLOR_STATE
        )
        info = await client.describe_flow(flow_id(cid))
    except FlowNotFoundError:
        return {"error": "unknown collection", "collection_id": cid}

    def lane(done, state) -> dict:
        s = v.get(state, "running")
        return {"boxes_done": v.get(done, 0), "state": s, "stopped_early": s == "stopped_early"}

    return {
        "collection_id": cid,
        "total_boxes": v.get(BOX_COUNT, 0),
        "flow_status": str(info.status),
        "ocr": lane(OCR_DONE, OCR_STATE),
        "color_correction": lane(COLOR_DONE, COLOR_STATE),
    }


async def run(argv: list[str]) -> dict:
    cache = open_blob_cache(BlobCacheConfig(BLOB_DIR, 1 << 28))
    flow = DigitizationFlow()
    registry = Registry([flow], allow_async_handlers=True)
    client = AsyncClient(registry, cache, ClientOptions(server_address=SERVER))
    try:
        cmd, cid = argv[0], argv[1]
        if cmd == "start":
            return await start(client, flow, cid, int(argv[2]))
        if cmd == "stop":
            return await stop(client, flow, cid, argv[2] if len(argv) > 2 else "all")
        if cmd == "status":
            return await status(client, cid)
        return {"error": f"unknown command {cmd}"}
    finally:
        await client.close()
        cache.close()


def main() -> None:
    if len(sys.argv) < 3:
        print(__doc__)
        sys.exit(2)
    print(json.dumps(asyncio.run(run(sys.argv[1:])), default=str))


if __name__ == "__main__":
    main()
