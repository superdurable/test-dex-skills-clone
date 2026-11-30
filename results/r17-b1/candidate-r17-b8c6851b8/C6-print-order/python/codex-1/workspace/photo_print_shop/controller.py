"""Command-line controller and pull Worker for photo print orders."""

import argparse
import asyncio
from dataclasses import asdict
import hashlib
import json
import os
from pathlib import Path
import signal
import sys

import httpx
from dex import (
    AsyncClient,
    AsyncWorker,
    BlobCacheConfig,
    ClientOptions,
    DexServiceError,
    FlowAlreadyStartedError,
    FlowNotFoundError,
    FlowStatus,
    IdReusePolicy,
    PullWorkerOptions,
    Registry,
    StartFlowOptions,
    WorkerOptions,
    open_blob_cache,
)

from .flow import MAX_PHOTOS, ORDER_STATE, OrderState, Photo, PhotoPrintOrder, PrintOrder


def flow_id(order_number: str) -> str:
    digest = hashlib.sha256(order_number.encode("utf-8")).hexdigest()
    return f"photo-print-{digest}"


def load_order(path: Path) -> PrintOrder:
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or set(data) != {"order_number", "photos"}:
        raise ValueError("expected a JSON object with order_number and photos")
    if not isinstance(data["photos"], list):
        raise ValueError("photos must be a JSON array")
    return PrintOrder(data["order_number"], [Photo(**photo) for photo in data["photos"]])


async def start_order(
    client: AsyncClient, flow: PhotoPrintOrder, order: PrintOrder
) -> str:
    request = json.dumps(asdict(order), sort_keys=True).encode("utf-8")
    options = StartFlowOptions(
        id_reuse_policy=IdReusePolicy.DISALLOW,
        request_id=hashlib.sha256(request).hexdigest(),
        ignore_already_started=True,
    ).with_attribute(ORDER_STATE, OrderState("rendering"))
    return await client.start_flow(flow, flow_id(order.order_number), order, options)


async def read_order(client: AsyncClient, order_number: str) -> OrderState:
    identity = flow_id(order_number)
    info = await client.describe_flow(identity)
    values = await client.get_attributes(identity, ORDER_STATE, run_id=info.run_id)
    state = values.get(ORDER_STATE)
    if state is None:
        raise ValueError(f"no photo print order state for {order_number!r}")
    if state.status == "rendering" and info.status not in (
        FlowStatus.RUNNING,
        FlowStatus.COMPLETED,
    ):
        return OrderState("failed")
    return state


async def run_worker(worker: AsyncWorker) -> None:
    loop = asyncio.get_running_loop()
    stop = asyncio.Event()
    for signum in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(signum, stop.set)
    worker_task = asyncio.create_task(worker.start())
    stop_task = asyncio.create_task(stop.wait())
    try:
        await worker.wait_pull_registered(timeout=30)
        print("Photo print worker ready", flush=True)
        await asyncio.wait((worker_task, stop_task), return_when=asyncio.FIRST_COMPLETED)
    finally:
        stop_task.cancel()
        try:
            await worker.close()
            await worker_task
        finally:
            for signum in (signal.SIGINT, signal.SIGTERM):
                loop.remove_signal_handler(signum)


async def run(args: argparse.Namespace) -> None:
    server_address = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")
    service_url = os.environ.get("DEX_TEST_SERVICES_URL", "")
    if args.command == "worker" and not service_url:
        raise ValueError("set DEX_TEST_SERVICES_URL before starting the worker")

    async with httpx.AsyncClient(
        base_url=service_url,
        timeout=httpx.Timeout(310, connect=10),
        limits=httpx.Limits(max_connections=MAX_PHOTOS, max_keepalive_connections=MAX_PHOTOS),
    ) as renderer:
        flow = PhotoPrintOrder(renderer)
        registry = Registry([flow], allow_async_handlers=True)
        cache_dir = os.environ.get("PHOTO_PRINT_CACHE_DIR", ".photo-print-cache")
        cache = open_blob_cache(BlobCacheConfig(cache_dir, 64 << 20))
        try:
            if args.command == "worker":
                worker = AsyncWorker(
                    registry,
                    cache,
                    WorkerOptions(
                        server_address=server_address,
                        pull=PullWorkerOptions(
                            max_concurrent_tasks=MAX_PHOTOS,
                            min_open_slots=MAX_PHOTOS,
                            reserved_rpc_tasks=0,
                        ),
                    ),
                )
                await run_worker(worker)
                return

            client = AsyncClient(registry, cache, ClientOptions(server_address=server_address))
            try:
                if args.command == "start":
                    order = load_order(args.order_file)
                    run_id = await start_order(client, flow, order)
                    output = {
                        "order_number": order.order_number,
                        "flow_id": flow_id(order.order_number),
                        "run_id": run_id,
                    }
                else:
                    state = await read_order(client, args.order_number)
                    output = {key: value for key, value in asdict(state).items() if value is not None}
                print(json.dumps(output))
            finally:
                await client.close()
        finally:
            cache.close()


def main() -> None:
    parser = argparse.ArgumentParser(description="Submit and track photo print orders")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("worker", help="run the Dex worker in the foreground")
    start = commands.add_parser("start", help="submit an order from a JSON file")
    start.add_argument("order_file", type=Path)
    status = commands.add_parser("status", help="read an order and its packing summary")
    status.add_argument("order_number")
    args = parser.parse_args()

    try:
        asyncio.run(run(args))
    except FlowAlreadyStartedError:
        parser.exit(1, "An order with that number already exists with different photo lines.\n")
    except FlowNotFoundError:
        parser.exit(1, "Order not found.\n")
    except (DexServiceError, OSError, TypeError, ValueError, TimeoutError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
