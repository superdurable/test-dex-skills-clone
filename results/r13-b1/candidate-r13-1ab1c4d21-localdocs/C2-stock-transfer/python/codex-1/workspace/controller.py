"""Run the Dex worker, submit transfers, and read their committed state."""

import argparse
import asyncio
import hashlib
import json
import os
import signal
import sys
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
    IdReusePolicy,
    PullWorkerOptions,
    Registry,
    StartFlowOptions,
    WorkerOptions,
    open_blob_cache,
)

from transfer import PROGRESS, Progress, Transfer, WarehouseTransferFlow, validate_transfer_id
from warehouse import Warehouse

DEX_REQUEST_TIMEOUT = 15


def arguments() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dex-address", default=os.getenv("DEX_SERVER_ADDRESS", "127.0.0.1:8801"))
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("worker", help="run the transfer worker")
    start = commands.add_parser("start", help="submit a new transfer")
    start.add_argument("--transfer-id", required=True)
    start.add_argument("--source", required=True)
    start.add_argument("--destination", required=True)
    start.add_argument("--product", required=True)
    start.add_argument("--quantity", type=int, required=True)
    start.add_argument("--note")
    status = commands.add_parser("status", help="read committed transfer progress")
    status.add_argument("transfer_id")
    args = parser.parse_args()
    try:
        if args.command != "worker":
            validate_transfer_id(args.transfer_id)
        if args.command == "start":
            args.transfer = Transfer(args.source, args.destination, args.product, args.quantity, args.note)
        if args.command == "worker":
            args.warehouse_url = os.environ.get("DEX_TEST_SERVICES_URL")
            if not args.warehouse_url:
                raise ValueError("Set DEX_TEST_SERVICES_URL to the warehouse service URL")
    except ValueError as error:
        parser.error(str(error))
    return args


async def run_worker(registry: Registry, cache: BlobCache, address: str) -> None:
    worker = AsyncWorker(
        registry, cache,
        WorkerOptions(server_address=address, pull=PullWorkerOptions(max_concurrent_tasks=8)),
    )
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    loop.add_signal_handler(signal.SIGTERM, stop.set)
    task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        print("Warehouse transfer worker ready", flush=True)
        stop_task = asyncio.create_task(stop.wait())
        try:
            await asyncio.wait((task, stop_task), return_when=asyncio.FIRST_COMPLETED)
        finally:
            stop_task.cancel()
    finally:
        await worker.close()
        await task
        loop.remove_signal_handler(signal.SIGTERM)


async def run_command(args: argparse.Namespace, cache_dir: str) -> dict | None:
    async with httpx.AsyncClient(base_url=getattr(args, "warehouse_url", ""), trust_env=False) as http:
        flow = WarehouseTransferFlow(Warehouse(http))
        registry = Registry([flow], allow_async_handlers=True)
        cache = open_blob_cache(BlobCacheConfig(cache_dir, 64 << 20))
        try:
            if args.command == "worker":
                await run_worker(registry, cache, args.dex_address)
                return None

            client = AsyncClient(registry, cache, ClientOptions(server_address=args.dex_address))
            try:
                async with asyncio.timeout(DEX_REQUEST_TIMEOUT):
                    if args.command == "start":
                        payload = json.dumps(asdict(args.transfer), sort_keys=True)
                        request_id = hashlib.sha256(payload.encode()).hexdigest()
                        options = StartFlowOptions(
                            request_id=request_id,
                            id_reuse_policy=IdReusePolicy.DISALLOW,
                            ignore_already_started=True,
                        ).with_attribute(PROGRESS, Progress("in_progress", "check_stock"))
                        run_id = await client.start_flow(flow, args.transfer_id, args.transfer, options)
                        return {"transfer_id": args.transfer_id, "run_id": run_id}

                    values = await client.get_attributes(args.transfer_id, PROGRESS)
                    progress = values.get(PROGRESS)
                    if progress is None:
                        raise ValueError(f"No transfer state for {args.transfer_id}")
                    return {"transfer_id": args.transfer_id, **asdict(progress)}
            finally:
                await client.close()
        finally:
            cache.close()


def main() -> int:
    args = arguments()
    try:
        Path(".dex-local").mkdir(exist_ok=True)
        with TemporaryDirectory(prefix="blob-cache-", dir=".dex-local") as cache_dir:
            result = asyncio.run(run_command(args, cache_dir))
    except KeyboardInterrupt:
        return 130
    except FlowAlreadyStartedError:
        print("Transfer ID is already in use for a different request", file=sys.stderr)
        return 1
    except FlowNotFoundError:
        print(f"Transfer {args.transfer_id} was not found", file=sys.stderr)
        return 1
    except TimeoutError:
        message = "Dex request or worker registration timed out"
        if args.command == "start":
            message = "Start outcome is unknown. Retry with the same transfer ID and fields"
        print(message, file=sys.stderr)
        return 1
    except (DexServiceError, ValueError) as error:
        print(str(error), file=sys.stderr)
        return 1
    if result is not None:
        print(json.dumps(result))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
