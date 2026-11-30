import argparse
import asyncio
import json
import os
import signal
import sys
from dataclasses import asdict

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
    IdReusePolicy,
    PullWorkerOptions,
    Registry,
    RPCInvokeOptions,
    StartFlowOptions,
    WorkerOptions,
    open_blob_cache,
)

from .process import (
    COLLECTION,
    COLOR_PROGRESS,
    OCR_PROGRESS,
    STOP_REQUESTED,
    Collection,
    Digitization,
    Progress,
    flow_id,
)


async def start(client: AsyncClient, flow: Digitization, collection: Collection) -> str:
    options = StartFlowOptions(
        id_reuse_policy=IdReusePolicy.DISALLOW,
        request_id=f"start-v1-{collection.box_count}",
        ignore_already_started=True,
    ).with_attribute(COLLECTION, collection)
    return await client.start_flow(flow, flow_id(collection.collection_id), collection, options)


async def status(client: AsyncClient, collection_id: str) -> dict:
    values = await client.get_attributes(
        flow_id(collection_id), COLLECTION, OCR_PROGRESS, COLOR_PROGRESS, STOP_REQUESTED
    )
    collection = values.get(COLLECTION)
    if collection is None:
        raise ValueError(f"No digitization for collection {collection_id!r}")

    ocr = values.get(OCR_PROGRESS, Progress())
    color = values.get(COLOR_PROGRESS, Progress())
    terminal = {"completed", "stopped", "failed"}
    return {
        **asdict(collection),
        "finished": ocr.status in terminal and color.status in terminal,
        "stop_requested": values.get(STOP_REQUESTED, False),
        "ocr": asdict(ocr),
        "color_correction": asdict(color),
    }


async def stop(client: AsyncClient, flow: Digitization, collection_id: str) -> dict:
    try:
        await client.invoke_rpc(
            flow.request_stop,
            flow_id(collection_id),
            options=RPCInvokeOptions(request_id="stop-v1"),
        )
    except (FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError):
        # A digitization may reach its terminal state before the stop arrives.
        current = await status(client, collection_id)
        if current["finished"]:
            return current
        raise
    return await status(client, collection_id)


async def run_worker(registry, cache, server: str) -> None:
    worker = AsyncWorker(
        registry,
        cache,
        WorkerOptions(
            server_address=server,
            pull=PullWorkerOptions(max_concurrent_tasks=8, reserved_rpc_tasks=2),
        ),
    )
    shutdown = asyncio.Event()
    loop = asyncio.get_running_loop()
    for signum in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(signum, shutdown.set)

    worker_task = asyncio.create_task(worker.start())
    shutdown_task = asyncio.create_task(shutdown.wait())
    try:
        await worker.wait_pull_registered(timeout=30)
        print(f"Dex worker ready on {server}", flush=True)
        await asyncio.wait(
            (worker_task, shutdown_task), return_when=asyncio.FIRST_COMPLETED
        )
    finally:
        shutdown_task.cancel()
        await worker.close()
        await worker_task


async def run(args: argparse.Namespace) -> None:
    cache = open_blob_cache(BlobCacheConfig(args.cache_dir, 1 << 26))
    try:
        if args.command == "worker":
            base_url = os.environ.get("DEX_TEST_SERVICES_URL")
            if not base_url:
                raise ValueError("Set DEX_TEST_SERVICES_URL to the services base URL")
            async with httpx.AsyncClient(
                base_url=base_url,
                timeout=httpx.Timeout(22 * 60, connect=10, pool=10, write=10),
            ) as services:
                flow = Digitization(services)
                registry = Registry([flow], allow_async_handlers=True)
                await run_worker(registry, cache, args.dex_address)
            return

        flow = Digitization()
        registry = Registry([flow], allow_async_handlers=True)
        async with AsyncClient(
            registry, cache, ClientOptions(server_address=args.dex_address)
        ) as client:
            async with asyncio.timeout(30):
                if args.command == "start":
                    collection = Collection(args.collection_id, args.box_count)
                    run_id = await start(client, flow, collection)
                    result = {"flow_id": flow_id(collection.collection_id), "run_id": run_id}
                elif args.command == "stop":
                    result = await stop(client, flow, args.collection_id)
                else:
                    result = await status(client, args.collection_id)
            print(json.dumps(result, indent=2))
    finally:
        cache.close()


def main() -> None:
    parser = argparse.ArgumentParser(description="Control archive digitizations in Dex")
    parser.add_argument(
        "--dex-address", default=os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")
    )
    parser.add_argument(
        "--cache-dir", default=os.environ.get("DEX_BLOB_CACHE_DIR", ".dex-blob-cache")
    )
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("worker", help="Run the digitization worker")
    start_command = commands.add_parser("start", help="Start a collection")
    start_command.add_argument("collection_id")
    start_command.add_argument("box_count", type=int)
    for command, help_text in (
        ("stop", "Drain each admitted box and stop the collection"),
        ("status", "Read the collection's committed progress"),
    ):
        commands.add_parser(command, help=help_text).add_argument("collection_id")

    try:
        asyncio.run(run(parser.parse_args()))
    except (DexServiceError, ValueError, TimeoutError) as exc:
        print(str(exc) or "Timed out waiting for Dex", file=sys.stderr)
        raise SystemExit(1) from exc


if __name__ == "__main__":
    main()
