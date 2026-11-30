import argparse
import asyncio
import hashlib
import json
import os
import signal
from dataclasses import asdict
from pathlib import Path
from tempfile import TemporaryDirectory

import httpx
from dex import (
    AsyncClient,
    AsyncWorker,
    BlobCache,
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

from print_order import FAILED_LINES, MAX_PHOTOS, PACKING_SUMMARY, Order, Photo, PrintOrderFlow


def flow_id(order_number: str) -> str:
    if not order_number.strip():
        raise ValueError("order_number must be a non-empty string")
    return "print-order-" + hashlib.sha256(order_number.encode()).hexdigest()


def load_order(filename: Path) -> Order:
    data = json.loads(filename.read_text(encoding="utf-8"))
    if not isinstance(data, dict) or not isinstance(data.get("photos"), list):
        raise ValueError("order JSON must be an object with a photos list")
    data["photos"] = [Photo(**photo) for photo in data["photos"]]
    return Order(**data)


async def submit(client: AsyncClient, flow: PrintOrderFlow, order: Order) -> dict:
    order_id = flow_id(order.order_number)
    payload = json.dumps(asdict(order), sort_keys=True, separators=(",", ":")).encode()
    options = StartFlowOptions(
        request_id=hashlib.sha256(payload).hexdigest(),
        ignore_already_started=True,
        id_reuse_policy=IdReusePolicy.DISALLOW,
    )
    try:
        run_id = await client.start_flow(flow, order_id, order, options)
    except FlowAlreadyStartedError as error:
        raise ValueError(f"Order {order.order_number!r} already exists with different input") from error
    return {"order_number": order.order_number, "flow_id": order_id, "run_id": run_id}


async def read_order(client: AsyncClient, order_number: str) -> dict:
    order_id = flow_id(order_number)
    try:
        info = await client.describe_flow(order_id)
    except FlowNotFoundError as error:
        raise ValueError(f"Order {order_number!r} was not found") from error

    state = {"order_number": order_number, "run_id": info.run_id}
    if info.status is FlowStatus.RUNNING:
        return {**state, "status": "rendering"}
    if info.status is FlowStatus.COMPLETED:
        values = await client.get_attributes(order_id, PACKING_SUMMARY)
        return {**state, "status": "ready", "packing_summary": asdict(values[PACKING_SUMMARY])}
    if info.status is FlowStatus.FAILED:
        values = await client.get_attributes(order_id, FAILED_LINES)
        state["failed_lines"] = values.get(FAILED_LINES, [])
    return {**state, "status": info.status.value}


async def run_worker(registry: Registry, cache: BlobCache, address: str) -> None:
    worker = AsyncWorker(
        registry,
        cache,
        WorkerOptions(
            server_address=address,
            pull=PullWorkerOptions(max_concurrent_tasks=MAX_PHOTOS + 1, reserved_rpc_tasks=0),
        ),
    )
    loop = asyncio.get_running_loop()
    shutdown = asyncio.Event()
    signals = (signal.SIGINT, signal.SIGTERM)
    for sig in signals:
        loop.add_signal_handler(sig, shutdown.set)

    serving = asyncio.create_task(worker.start())
    registered = asyncio.create_task(worker.wait_pull_registered(timeout=30))
    stopping = asyncio.create_task(shutdown.wait())
    try:
        done, _ = await asyncio.wait((serving, registered, stopping), return_when=asyncio.FIRST_COMPLETED)
        if registered in done:
            registered.result()
            print(f"Worker ready at {address} (PID {os.getpid()})", flush=True)
            await asyncio.wait((serving, stopping), return_when=asyncio.FIRST_COMPLETED)
    finally:
        registered.cancel()
        stopping.cancel()
        try:
            await worker.close()
        finally:
            await asyncio.gather(registered, stopping, return_exceptions=True)
            for sig in signals:
                loop.remove_signal_handler(sig)
            await serving


async def run(args: argparse.Namespace) -> dict | None:
    service_url = os.environ.get("DEX_TEST_SERVICES_URL", "")
    if args.command == "worker":
        url = httpx.URL(service_url)
        if url.scheme not in ("http", "https") or not url.host:
            raise ValueError("Set DEX_TEST_SERVICES_URL to the render service base URL")

    # Each process uses its own local cache. Authoritative state stays in Dex.
    with TemporaryDirectory(prefix=".dex-cache-", dir=Path(__file__).resolve().parent) as directory:
        cache = open_blob_cache(BlobCacheConfig(directory, 64 * 1024**2))
        try:
            async with httpx.AsyncClient(
                base_url=service_url if args.command == "worker" else "",
                timeout=httpx.Timeout(305, connect=10),
                limits=httpx.Limits(max_connections=MAX_PHOTOS, max_keepalive_connections=MAX_PHOTOS),
            ) as service:
                flow = PrintOrderFlow(service)
                registry = Registry([flow], allow_async_handlers=True)
                if args.command == "worker":
                    await run_worker(registry, cache, args.dex_address)
                    return None
                async with AsyncClient(registry, cache, ClientOptions(server_address=args.dex_address)) as client:
                    if args.command == "submit":
                        return await submit(client, flow, load_order(args.order_file))
                    return await read_order(client, args.order_number)
        finally:
            cache.close()


def main() -> None:
    parser = argparse.ArgumentParser(description="Submit and inspect photo print orders in Dex.")
    parser.add_argument("--dex-address", default=os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801"))
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("worker", help="run the Dex Worker")
    submit_command = commands.add_parser("submit", help="submit an order from a JSON file")
    submit_command.add_argument("order_file", type=Path)
    status_command = commands.add_parser("status", help="read the status and any packing summary")
    status_command.add_argument("order_number")
    args = parser.parse_args()

    try:
        result = asyncio.run(run(args))
    except (ValueError, TypeError, OSError, DexServiceError, httpx.InvalidURL) as error:
        parser.exit(1, f"{error}\n")
    if result is not None:
        print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
