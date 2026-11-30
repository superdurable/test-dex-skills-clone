"""Start transfers, read their state, or run their Dex Worker."""

import argparse
from collections.abc import Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import signal
import sys
from tempfile import TemporaryDirectory

from dex import (
    BlobCacheConfig,
    Client,
    ClientOptions,
    DexServiceError,
    FlowAlreadyStartedError,
    FlowNotFoundError,
    IdReusePolicy,
    PullWorkerOptions,
    Registry,
    StartFlowOptions,
    Worker,
    WorkerOptions,
    open_blob_cache,
)

from transfer_flow import REQUEST, STATE, TransferRequest, TransferState, WarehouseTransfer
from warehouse import Warehouse

CACHE_ROOT = Path(__file__).resolve().parent / ".dex-cache"


def transfer_id_type(value: str) -> str:
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}", value):
        raise argparse.ArgumentTypeError("use 1–128 letters, digits, dots, underscores, or hyphens")
    return value


class TransferController:
    def __init__(self, client: Client, flow: WarehouseTransfer) -> None:
        self.client = client
        self.flow = flow

    def start(self, transfer_id: str, request: TransferRequest) -> str:
        transfer_id_type(transfer_id)
        payload = json.dumps([transfer_id, asdict(request)], sort_keys=True, separators=(",", ":"))
        request_id = sha256(payload.encode("utf-8")).hexdigest()
        options = (
            StartFlowOptions(
                request_id=request_id,
                ignore_already_started=True,
                id_reuse_policy=IdReusePolicy.DISALLOW,
            )
            .with_attribute(REQUEST, request)
            .with_attribute(STATE, TransferState())
        )
        return self.client.start_flow(self.flow, transfer_id, request, options)

    def status(self, transfer_id: str) -> dict:
        transfer_id_type(transfer_id)
        attributes = self.client.get_attributes(transfer_id, REQUEST, STATE)
        state = attributes.get(STATE, TransferState())
        request = attributes.get(REQUEST)
        return {
            "transfer_id": transfer_id,
            "request": asdict(request) if request is not None else None,
            **asdict(state),
        }


def _interrupt(signum: int, frame: object) -> None:
    raise KeyboardInterrupt


def _serve(worker: Worker) -> None:
    signal.signal(signal.SIGTERM, _interrupt)
    with ThreadPoolExecutor(max_workers=1) as executor:
        task = executor.submit(worker.start)
        try:
            worker.wait_pull_registered(timeout=30)
            print(f"Warehouse transfer Worker ready (PID {os.getpid()})", flush=True)
            task.result()
        finally:
            worker.close()


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dex-address", default=os.getenv("DEX_SERVER_ADDRESS", "127.0.0.1:8801"))
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("worker", help="run the transfer Worker in the foreground")
    start = commands.add_parser("start", help="submit a transfer")
    start.add_argument("transfer_id", type=transfer_id_type)
    start.add_argument("source")
    start.add_argument("destination")
    start.add_argument("product")
    start.add_argument("quantity", type=int)
    start.add_argument("--note")
    status = commands.add_parser("status", help="read a submitted transfer")
    status.add_argument("transfer_id", type=transfer_id_type)
    args = parser.parse_args(argv)
    warehouse = Warehouse(os.getenv("DEX_TEST_SERVICES_URL"))
    flow = WarehouseTransfer(warehouse)
    registry = Registry([flow])

    try:
        if args.command == "worker":
            warehouse.check_configuration()
        CACHE_ROOT.mkdir(exist_ok=True)
        with TemporaryDirectory(dir=CACHE_ROOT) as directory:
            cache = open_blob_cache(BlobCacheConfig(directory, 64 * 1024**2))
            try:
                if args.command == "worker":
                    with Worker(
                        registry,
                        cache,
                        WorkerOptions(
                            server_address=args.dex_address,
                            pull=PullWorkerOptions(max_concurrent_tasks=8),
                        ),
                    ) as worker:
                        _serve(worker)
                    return 0
                with Client(registry, cache, ClientOptions(server_address=args.dex_address)) as client:
                    controller = TransferController(client, flow)
                    if args.command == "start":
                        request = TransferRequest(
                            args.source, args.destination, args.product, args.quantity, args.note
                        )
                        run_id = controller.start(args.transfer_id, request)
                        result = {"transfer_id": args.transfer_id, "run_id": run_id}
                    else:
                        result = controller.status(args.transfer_id)
                    print(json.dumps(result))
                    return 0
            finally:
                cache.close()
    except FlowAlreadyStartedError:
        message = f"Transfer ID {args.transfer_id!r} is already in use with a different request"
    except FlowNotFoundError:
        message = f"Transfer ID {args.transfer_id!r} was not found"
    except (DexServiceError, ValueError, TimeoutError) as error:
        message = str(error)
    except KeyboardInterrupt:
        return 130

    print(message, file=sys.stderr)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
