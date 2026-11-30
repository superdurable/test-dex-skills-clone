import argparse
import json
import os
import signal
import sys
from base64 import urlsafe_b64encode
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import asdict
from pathlib import Path
from threading import Event
from time import sleep
from urllib.parse import urlsplit
from uuid import uuid4

from dex import (
    BlobCacheConfig,
    Client,
    ClientOptions,
    DexServiceError,
    FlowClosingError,
    FlowNotActiveOrNotFoundError,
    IdReusePolicy,
    PullWorkerOptions,
    Registry,
    RPCInvokeOptions,
    RpcLockConflictError,
    StartFlowOptions,
    Worker,
    WorkerOptions,
    open_blob_cache,
)

from .flow import NOTE_LIMIT, ORDER, ActionResult, OrderState, PurchaseOrderFlow


def order_id(purchase_order_number: str) -> str:
    if (
        not purchase_order_number
        or purchase_order_number != purchase_order_number.strip()
        or len(purchase_order_number) > 100
        or not purchase_order_number.isprintable()
    ):
        raise ValueError("Purchase order number must contain 1 to 100 printable characters")
    encoded = urlsafe_b64encode(purchase_order_number.encode()).decode().rstrip("=")
    return f"purchase-order-{encoded}"


class PurchaseOrderController:
    def __init__(self, client: Client, flow: PurchaseOrderFlow) -> None:
        self.client = client
        self.flow = flow

    def start(self, purchase_order_number: str) -> str:
        flow_id = order_id(purchase_order_number)
        options = StartFlowOptions(
            request_id=flow_id,
            ignore_already_started=True,
            id_reuse_policy=IdReusePolicy.DISALLOW,
        ).with_attribute(ORDER, OrderState(purchase_order_number))
        return self.client.start_flow(self.flow, flow_id, purchase_order_number, options)

    def get(self, purchase_order_number: str) -> OrderState:
        values = self.client.get_attributes(order_id(purchase_order_number), ORDER)
        return values[ORDER]

    def confirm(self, purchase_order_number: str, note: str) -> ActionResult:
        return self._act("confirm", purchase_order_number, note)

    def decline(self, purchase_order_number: str, note: str) -> ActionResult:
        return self._act("decline", purchase_order_number, note)

    def cancel(self, purchase_order_number: str) -> ActionResult:
        return self._act("cancel", purchase_order_number)

    def _act(self, action: str, purchase_order_number: str, note: str | None = None) -> ActionResult:
        flow_id = order_id(purchase_order_number)
        if action != "cancel" and (note is None or not 1 <= len(note.strip()) <= NOTE_LIMIT):
            raise ValueError(f"Supplier note must contain 1 to {NOTE_LIMIT} characters")

        options = RPCInvokeOptions(request_id=str(uuid4()))
        delay = 0.005
        for attempt in range(8):
            try:
                if action == "cancel":
                    return self.client.invoke_rpc(self.flow.cancel, flow_id, options=options)
                handler = self.flow.confirm if action == "confirm" else self.flow.decline
                return self.client.invoke_rpc(handler, flow_id, note, options=options)
            except RpcLockConflictError:
                if attempt == 7:
                    raise
                sleep(delay)
                delay *= 2
            except (FlowNotActiveOrNotFoundError, FlowClosingError):
                return ActionResult(False, self.get(purchase_order_number))

        raise AssertionError("RPC retry loop ended without a result")


@contextmanager
def dex_runtime(services_url: str | None = None):
    flow = PurchaseOrderFlow(services_url)
    registry = Registry([flow])
    address = os.getenv("DEX_SERVER_ADDRESS", "127.0.0.1:8801")
    cache_dir = Path(os.getenv("DEX_BLOB_CACHE_DIR", ".dex/blob-cache")).resolve()
    cache_dir.mkdir(parents=True, exist_ok=True)
    cache = open_blob_cache(BlobCacheConfig(str(cache_dir), 128 << 20))
    try:
        yield flow, registry, address, cache
    finally:
        cache.close()


@contextmanager
def connect():
    with dex_runtime() as (flow, registry, address, cache):
        client = Client(registry, cache, ClientOptions(server_address=address))
        try:
            yield PurchaseOrderController(client, flow)
        finally:
            client.close()


def run_worker() -> None:
    services_url = os.getenv("DEX_TEST_SERVICES_URL", "").rstrip("/")
    url = urlsplit(services_url)
    if url.scheme not in {"http", "https"} or not url.hostname or url.query or url.fragment:
        raise ValueError("Set DEX_TEST_SERVICES_URL to the provided HTTP service base URL")

    stop_requested = Event()

    def request_stop(_signal, _frame):
        stop_requested.set()

    signal.signal(signal.SIGINT, request_stop)
    signal.signal(signal.SIGTERM, request_stop)

    with dex_runtime(services_url) as (_, registry, address, cache):
        worker = Worker(
            registry,
            cache,
            WorkerOptions(
                server_address=address,
                pull=PullWorkerOptions(max_concurrent_tasks=8, reserved_rpc_tasks=2),
            ),
        )
        with ThreadPoolExecutor(max_workers=1) as executor:
            running = executor.submit(worker.start)
            try:
                worker.wait_pull_registered(timeout=15)
                print(f"Worker ready on {address} (PID {os.getpid()})", flush=True)
                while not stop_requested.wait(0.25) and not running.done():
                    pass
            finally:
                worker.close()
                running.result()


def main() -> int:
    parser = argparse.ArgumentParser(description="Run or control the Dex purchase order workflow")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("worker", help="run the Dex Worker")
    for name in ("start", "confirm", "decline", "cancel", "get"):
        command = commands.add_parser(name)
        command.add_argument("purchase_order_number")
        if name in {"confirm", "decline"}:
            command.add_argument("note")

    args = parser.parse_args()
    try:
        if args.command == "worker":
            run_worker()
            return 0

        number = args.purchase_order_number
        with connect() as controller:
            if args.command == "start":
                result = {"flow_id": order_id(number), "run_id": controller.start(number)}
            elif args.command == "confirm":
                result = asdict(controller.confirm(number, args.note))
            elif args.command == "decline":
                result = asdict(controller.decline(number, args.note))
            elif args.command == "cancel":
                result = asdict(controller.cancel(number))
            else:
                result = asdict(controller.get(number))
        print(json.dumps(result, ensure_ascii=False))
        return 0
    except (DexServiceError, ValueError, TimeoutError) as error:
        print(str(error), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
