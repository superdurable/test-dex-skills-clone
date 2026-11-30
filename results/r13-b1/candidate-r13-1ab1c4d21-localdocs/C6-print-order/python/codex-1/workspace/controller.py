"""Run the Dex Worker, submit an order, or read its state."""

import argparse
import asyncio
from dataclasses import asdict
from hashlib import sha256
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
    IdReusePolicy,
    PullWorkerOptions,
    Registry,
    StartFlowOptions,
    WorkerOptions,
    open_blob_cache,
)

from print_order import (
    MAX_PHOTOS,
    ORDER_STATE,
    REQUEST_TIMEOUT,
    OrderState,
    Photo,
    PrintOrder,
    PrintOrderRequest,
    require_text,
)


def flow_id(order_number: str) -> str:
    require_text(order_number, "order_number")
    return "print-order-" + sha256(order_number.encode()).hexdigest()


def read_request(path: Path) -> PrintOrderRequest:
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or not isinstance(data.get("photos"), list):
        raise ValueError("order JSON must be an object with a photos list")
    return PrintOrderRequest(**{**data, "photos": [Photo(**photo) for photo in data["photos"]]})


async def submit(client: AsyncClient, flow: PrintOrder, order: PrintOrderRequest) -> dict[str, str]:
    identity = flow_id(order.order_number)
    payload = json.dumps(asdict(order), sort_keys=True, separators=(",", ":"))
    options = StartFlowOptions(
        id_reuse_policy=IdReusePolicy.DISALLOW,
        request_id=sha256(payload.encode()).hexdigest(),
        ignore_already_started=True,
    ).with_attribute(ORDER_STATE, OrderState("rendering"))
    run_id = await client.start_flow(flow, identity, order, options)
    return {"order_number": order.order_number, "flow_id": identity, "run_id": run_id}


async def status(client: AsyncClient, order_number: str) -> dict:
    values = await client.get_attributes(flow_id(order_number), ORDER_STATE)
    state = values[ORDER_STATE]
    return {"order_number": order_number, **asdict(state)}


async def serve(address: str, cache_dir: Path) -> None:
    service_url = os.environ.get("DEX_TEST_SERVICES_URL")
    if not service_url:
        raise ValueError("set DEX_TEST_SERVICES_URL to the render service base URL")

    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    signals = (signal.SIGINT, signal.SIGTERM)
    for sig in signals:
        loop.add_signal_handler(sig, stop.set)

    try:
        async with httpx.AsyncClient(
            base_url=service_url,
            timeout=REQUEST_TIMEOUT.total_seconds(),
            limits=httpx.Limits(max_connections=MAX_PHOTOS, max_keepalive_connections=20),
        ) as service:
            registry = Registry([PrintOrder(service)], allow_async_handlers=True)
            cache = open_blob_cache(BlobCacheConfig(str(cache_dir), 1 << 28))
            try:
                worker = AsyncWorker(
                    registry,
                    cache,
                    WorkerOptions(
                        server_address=address,
                        pull=PullWorkerOptions(
                            max_concurrent_tasks=MAX_PHOTOS + 1,
                            reserved_rpc_tasks=0,
                            stop_on_permanent_stream_rejection=True,
                        ),
                    ),
                )
                async with asyncio.TaskGroup() as tasks:
                    tasks.create_task(worker.start())
                    try:
                        await worker.wait_pull_registered(timeout=30)
                        print(f"Worker ready at {address} (PID {os.getpid()})", flush=True)
                        await stop.wait()
                    finally:
                        await worker.close()
            finally:
                cache.close()
    finally:
        for sig in signals:
            loop.remove_signal_handler(sig)


async def run(args: argparse.Namespace) -> None:
    if args.command == "worker":
        await serve(args.dex_address, args.cache_dir / "worker")
        return

    order = read_request(args.order_json) if args.command == "submit" else None
    flow = PrintOrder()
    registry = Registry([flow], allow_async_handlers=True)
    cache = open_blob_cache(BlobCacheConfig(str(args.cache_dir / "controller"), 1 << 28))
    try:
        options = ClientOptions(server_address=args.dex_address)
        async with AsyncClient(registry, cache, options) as client:
            if order is not None:
                result = await submit(client, flow, order)
            else:
                result = await status(client, args.order_number)
            print(json.dumps(result))
    finally:
        cache.close()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dex-address", default=os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801"))
    parser.add_argument("--cache-dir", type=Path, default=Path(".dex/cache"))
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("worker", help="run the render Worker in the foreground")
    commands.add_parser("submit", help="submit a new order").add_argument("order_json", type=Path)
    commands.add_parser("status", help="read an order and its packing summary").add_argument("order_number")
    args = parser.parse_args()
    try:
        asyncio.run(run(args))
    except (DexServiceError, OSError, TypeError, ValueError) as error:
        print(error, file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
