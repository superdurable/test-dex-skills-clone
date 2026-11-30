"""Start a transfer, read its state, or run the Dex Worker."""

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
from uuid import uuid4

import httpx
from dex import (
    AsyncClient,
    AsyncWorker,
    BlobCache,
    BlobCacheConfig,
    ClientOptions,
    DexServiceError,
    IdReusePolicy,
    Registry,
    StartFlowOptions,
    WorkerOptions,
    open_blob_cache,
)

from .flow import (
    TRANSFER_STATE,
    TransferRequest,
    TransferState,
    WarehouseTransfer,
    validate_transfer_id,
)
from .warehouse import Warehouse


def flow_id(transfer_id: str) -> str:
    validate_transfer_id(transfer_id)
    return f"warehouse-transfer-{transfer_id}"


class TransferController:
    def __init__(self, client: AsyncClient, flow: WarehouseTransfer) -> None:
        self.client = client
        self.flow = flow

    async def start_transfer(self, request: TransferRequest) -> str:
        """Submit a transfer and return the accepted Dex run ID."""
        request_payload = json.dumps(asdict(request), sort_keys=True)
        request_id = hashlib.sha256(request_payload.encode()).hexdigest()
        options = StartFlowOptions(
            id_reuse_policy=IdReusePolicy.DISALLOW,
            request_id=request_id,
            ignore_already_started=True,
        ).with_attribute(TRANSFER_STATE, TransferState())
        return await self.client.start_flow(
            self.flow, flow_id(request.transfer_id), request, options
        )

    async def get_state(self, transfer_id: str) -> TransferState:
        values = await self.client.get_attributes(flow_id(transfer_id), TRANSFER_STATE)
        return values[TRANSFER_STATE]


async def serve_worker(registry: Registry, cache: BlobCache, address: str) -> None:
    worker = AsyncWorker(registry, cache, WorkerOptions(server_address=address))
    loop = asyncio.get_running_loop()
    stopping = asyncio.Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, stopping.set)
    serving = asyncio.create_task(worker.start())
    stop_signal = asyncio.create_task(stopping.wait())
    try:
        await worker.wait_pull_registered(timeout=30)
        print(f"Warehouse transfer worker ready (PID {os.getpid()})", flush=True)
        await asyncio.wait((serving, stop_signal), return_when=asyncio.FIRST_COMPLETED)
    finally:
        stop_signal.cancel()
        await worker.close()
        await serving
        for sig in (signal.SIGINT, signal.SIGTERM):
            loop.remove_signal_handler(sig)


async def run(args: argparse.Namespace) -> None:
    is_worker = args.command == "worker"
    base_url = os.environ["DEX_TEST_SERVICES_URL"] if is_worker else ""
    if is_worker:
        url = httpx.URL(base_url)
        if url.scheme not in {"http", "https"} or not url.host:
            raise ValueError("DEX_TEST_SERVICES_URL must be an HTTP(S) base URL")

    cache_root = Path(".dex-cache")
    cache_root.mkdir(exist_ok=True)
    async with httpx.AsyncClient(base_url=base_url) as http:
        flow = WarehouseTransfer(Warehouse(http))
        registry = Registry([flow], allow_async_handlers=True)
        with TemporaryDirectory(prefix=f"{args.command}-", dir=cache_root) as cache_path:
            cache = open_blob_cache(BlobCacheConfig(cache_path, 64 * 1024 * 1024))
            try:
                if is_worker:
                    await serve_worker(registry, cache, args.dex_address)
                    return

                options = ClientOptions(server_address=args.dex_address)
                async with AsyncClient(registry, cache, options) as client:
                    controller = TransferController(client, flow)
                    if args.command == "start":
                        request = TransferRequest(
                            args.transfer_id, args.source, args.destination, args.product,
                            args.quantity, args.note,
                        )
                        run_id = await controller.start_transfer(request)
                        print(json.dumps({
                            "transfer_id": request.transfer_id,
                            "flow_id": flow_id(request.transfer_id),
                            "run_id": run_id,
                        }))
                    else:
                        state = await controller.get_state(args.transfer_id)
                        print(json.dumps({"transfer_id": args.transfer_id, **asdict(state)}))
            finally:
                cache.close()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--dex-address", default=os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")
    )
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("worker", help="Run the transfer worker")
    start = commands.add_parser("start", help="Submit a transfer")
    start.add_argument("--transfer-id", help="Unique ID, generated if omitted")
    start.add_argument("--source", required=True)
    start.add_argument("--destination", required=True)
    start.add_argument("--product", required=True)
    start.add_argument("--quantity", required=True, type=int)
    start.add_argument("--note")
    status = commands.add_parser("status", help="Read a transfer's committed state")
    status.add_argument("transfer_id")
    args = parser.parse_args()
    if args.command == "start" and args.transfer_id is None:
        args.transfer_id = uuid4().hex
    try:
        asyncio.run(run(args))
    except KeyError as error:
        print(f"Missing configuration or state: {error}", file=sys.stderr)
        return 1
    except (DexServiceError, ValueError, RuntimeError, TimeoutError) as error:
        transfer_id = getattr(args, "transfer_id", None)
        message = f"{transfer_id}: {error}" if transfer_id else str(error)
        print(message, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
