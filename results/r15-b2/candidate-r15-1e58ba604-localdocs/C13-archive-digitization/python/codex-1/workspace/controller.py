"""Archivist commands and the Dex Worker entry point."""

import argparse
import asyncio
import json
import os
import signal
from dataclasses import asdict
from hashlib import sha256
from pathlib import Path

import httpx
from dex import (
    AsyncClient,
    AsyncWorker,
    BlobCacheConfig,
    ClientOptions,
    DexServiceError,
    FlowClosingError,
    FlowNotActiveOrNotFoundError,
    FlowNotFoundError,
    PullWorkerOptions,
    Registry,
    RPCInvokeOptions,
    RpcLockConflictError,
    StartFlowOptions,
    WorkerOptions,
    open_blob_cache,
)

from digitization import (
    COLLECTION,
    COLOR_PROGRESS,
    OCR_PROGRESS,
    STOP_REQUESTED,
    ArchiveDigitization,
    BoxService,
    Collection,
    TrackProgress,
    collection_flow_id,
)

CACHE_ROOT = Path(__file__).resolve().parent / ".dex-cache"


async def start_digitization(
    client: AsyncClient, flow: ArchiveDigitization, request: Collection
) -> dict:
    flow_id = collection_flow_id(request.collection_id)
    start_id = sha256(f"{flow_id}:{request.box_count}".encode()).hexdigest()
    options = StartFlowOptions(
        request_id=start_id, ignore_already_started=True
    ).with_attribute(COLLECTION, request)
    run_id = await client.start_flow(flow, flow_id, request, options)
    return {"collection_id": request.collection_id, "flow_id": flow_id, "run_id": run_id}


def track_status(progress: TrackProgress) -> dict:
    return {**asdict(progress), "stopped_early": progress.phase == "stopped"}


async def read_status(client: AsyncClient, collection_id: str) -> dict:
    flow_id = collection_flow_id(collection_id)
    values = await client.get_attributes(
        flow_id, COLLECTION, STOP_REQUESTED, OCR_PROGRESS, COLOR_PROGRESS
    )
    collection = values[COLLECTION]
    ocr = values.get(OCR_PROGRESS, TrackProgress())
    color = values.get(COLOR_PROGRESS, TrackProgress())
    terminal_phases = {"completed", "stopped", "failed"}
    return {
        "collection_id": collection.collection_id,
        "box_count": collection.box_count,
        "stop_requested": values.get(STOP_REQUESTED, False),
        "finished": ocr.phase in terminal_phases and color.phase in terminal_phases,
        "ocr": track_status(ocr),
        "color_correction": track_status(color),
    }


async def stop_digitization(client: AsyncClient, flow: ArchiveDigitization, collection_id: str) -> dict:
    flow_id = collection_flow_id(collection_id)
    options = RPCInvokeOptions(request_id="archive-request-stop")
    for delay in (0.05, 0.1, 0.2, 0.4, 0.8, 1.6, None):
        try:
            await client.invoke_rpc(flow.request_stop, flow_id, options=options)
            return {"collection_id": collection_id, "stop_requested": True}
        except RpcLockConflictError:
            if delay is None:
                raise
            await asyncio.sleep(delay)
        except (FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError):
            # An acknowledged previous stop or a completed run is a valid result.
            return await read_status(client, collection_id)
    raise AssertionError("unreachable stop retry")


async def run_worker(server: str) -> None:
    base_url = os.environ.get("DEX_TEST_SERVICES_URL", "").strip()
    if not base_url:
        raise ValueError("set DEX_TEST_SERVICES_URL before starting the Worker")

    shutdown = asyncio.Event()
    loop = asyncio.get_running_loop()
    for signum in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(signum, shutdown.set)

    async with httpx.AsyncClient(
        base_url=base_url.rstrip("/") + "/",
        timeout=httpx.Timeout(21 * 60, connect=10),
    ) as http:
        flow = ArchiveDigitization(BoxService(http))
        registry = Registry([flow], allow_async_handlers=True)
        cache = open_blob_cache(BlobCacheConfig(str(CACHE_ROOT / "worker"), 32 << 20))
        worker = AsyncWorker(
            registry,
            cache,
            WorkerOptions(
                server_address=server,
                pull=PullWorkerOptions(max_concurrent_tasks=16, reserved_rpc_tasks=2),
            ),
        )
        try:
            async with asyncio.TaskGroup() as group:
                worker_task = group.create_task(worker.start())
                try:
                    await worker.wait_pull_registered(timeout=30)
                    print(f"Digitization Worker registered with {server}", flush=True)
                    shutdown_task = group.create_task(shutdown.wait())
                    await asyncio.wait((worker_task, shutdown_task), return_when=asyncio.FIRST_COMPLETED)
                    shutdown_task.cancel()
                finally:
                    await worker.close()
        finally:
            cache.close()


async def run_command(args: argparse.Namespace) -> dict | None:
    if args.command == "worker":
        await run_worker(args.server)
        return None

    flow = ArchiveDigitization()
    registry = Registry([flow], allow_async_handlers=True)
    cache = open_blob_cache(BlobCacheConfig(str(CACHE_ROOT / "controller"), 32 << 20))
    try:
        async with AsyncClient(registry, cache, ClientOptions(server_address=args.server)) as client:
            async with asyncio.timeout(25):
                if args.command == "start":
                    request = Collection(args.collection_id, args.box_count)
                    return await start_digitization(client, flow, request)
                if args.command == "stop":
                    return await stop_digitization(client, flow, args.collection_id)
                return await read_status(client, args.collection_id)
    finally:
        cache.close()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--server", default=os.environ.get("DEX_SERVER_ADDRESS", "localhost:8801"))
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("worker", help="run the digitization Worker")
    start = commands.add_parser("start", help="start a digitization")
    start.add_argument("collection_id")
    start.add_argument("box_count", type=int)
    commands.add_parser("stop", help="finish in-progress boxes and stop").add_argument("collection_id")
    commands.add_parser("status", help="read committed progress").add_argument("collection_id")
    try:
        output = asyncio.run(run_command(parser.parse_args()))
    except (DexServiceError, ValueError, TimeoutError) as error:
        parser.exit(1, f"{error}\n")
    if output is not None:
        print(json.dumps(output, indent=2))


if __name__ == "__main__":
    main()
