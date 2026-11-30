import argparse
import json
import os
import signal
import sys
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import asdict, replace
from datetime import timedelta
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
from time import sleep, time_ns
from typing import Iterator
from uuid import uuid4

from dex import (
    BlobCacheConfig, Client, ClientOptions, DexServiceError, FlowAlreadyStartedError,
    FlowClosingError, FlowConfig, FlowNotActiveOrNotFoundError, FlowNotFoundError,
    IdReusePolicy, PullWorkerOptions, Registry, RPCInvokeOptions, RpcLockConflictError,
    StartFlowOptions, StepDurability, Worker, WorkerOptions, open_blob_cache,
)

from .flow import (
    FULFILMENT_NUMBER, ORDER, RESPONSE_WINDOW, SECOND_NS, Action, ActionResult,
    OrderState, PurchaseOrderFlow, validate_action,
)
from .services import HttpFulfilmentService, SQLiteOutcomeArchive


def flow_id(order_number: str) -> str:
    if not order_number.strip() or order_number != order_number.strip() or len(order_number) > 128:
        raise ValueError("Use a purchase order number of 1–128 characters without outer spaces.")
    return "purchase-order-" + sha256(order_number.encode("utf-8")).hexdigest()


class PurchaseOrderController:
    def __init__(
        self,
        client: Client,
        flow: PurchaseOrderFlow,
        archive: SQLiteOutcomeArchive,
    ) -> None:
        self.client = client
        self.flow = flow
        self.archive = archive

    def start(self, order_number: str) -> OrderState:
        identifier = flow_id(order_number)
        archived = self.archive.get(order_number)
        if archived is not None:
            return archived

        duration_ns = RESPONSE_WINDOW // timedelta(seconds=1) * SECOND_NS
        state = OrderState(order_number, time_ns() + duration_ns)
        options = StartFlowOptions(
            id_reuse_policy=IdReusePolicy.DISALLOW,
            request_id=f"place-{identifier}",
            ignore_already_started=True,
            config_override=FlowConfig(step_durability=StepDurability.SYNC),
        ).with_attribute(ORDER, state)
        try:
            self.client.start_flow(self.flow, identifier, None, options)
        except FlowAlreadyStartedError:
            pass
        return self.status(order_number)

    def status(self, order_number: str) -> OrderState:
        identifier = flow_id(order_number)
        archived = self.archive.get(order_number)
        if archived is not None:
            return archived
        try:
            values = self.client.get_attributes(identifier, ORDER, FULFILMENT_NUMBER)
            state = values.get(ORDER)
            if state is not None:
                return replace(state, fulfilment_number=values.get(FULFILMENT_NUMBER))
        except FlowNotFoundError:
            archived = self.archive.get(order_number)
            if archived is not None:
                return archived
        raise LookupError(f"Purchase order {order_number!r} was not found.")

    def submit(self, order_number: str, action: Action) -> ActionResult:
        identifier = flow_id(order_number)
        validate_action(action)
        archived = self.archive.get(order_number)
        if archived is not None:
            return ActionResult(False, archived)

        options = RPCInvokeOptions(request_id=uuid4().hex)
        for pause in (0.01, 0.02, 0.04, 0.08, 0.16, 0.32, None):
            try:
                return self.client.invoke_rpc(
                    self.flow.submit_action, identifier, action, options=options
                )
            except (FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowClosingError):
                return ActionResult(False, self.status(order_number))
            except RpcLockConflictError:
                if pause is None:
                    raise
                sleep(pause)
        raise AssertionError("RPC retry loop did not return or raise.")


def settings() -> tuple[Path, str]:
    directory = Path(os.environ.get("PURCHASE_ORDER_DATA_DIR", ".purchase-orders")).resolve()
    directory.mkdir(parents=True, exist_ok=True)
    return directory, os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")


@contextmanager
def open_controller() -> Iterator[PurchaseOrderController]:
    directory, address = settings()
    archive = SQLiteOutcomeArchive(directory / "outcomes.sqlite3")
    flow = PurchaseOrderFlow(archive, HttpFulfilmentService(None))
    with TemporaryDirectory(prefix="client-cache-", dir=directory) as cache_directory:
        cache = open_blob_cache(BlobCacheConfig(cache_directory, 16 * 1024 * 1024))
        try:
            client = Client(Registry([flow]), cache, ClientOptions(server_address=address))
            try:
                yield PurchaseOrderController(client, flow, archive)
            finally:
                client.close()
        finally:
            cache.close()


def run_worker() -> None:
    directory, address = settings()
    base_url = os.environ.get("DEX_TEST_SERVICES_URL")
    if not base_url:
        raise ValueError("Set DEX_TEST_SERVICES_URL before starting the Worker.")
    archive = SQLiteOutcomeArchive(directory / "outcomes.sqlite3")
    flow = PurchaseOrderFlow(archive, HttpFulfilmentService(base_url))
    cache = open_blob_cache(BlobCacheConfig(str(directory / "worker-cache"), 16 * 1024 * 1024))
    try:
        worker = Worker(
            Registry([flow]),
            cache,
            WorkerOptions(
                server_address=address,
                pull=PullWorkerOptions(max_concurrent_tasks=8, reserved_rpc_tasks=2),
            ),
        )
        with ThreadPoolExecutor(max_workers=1) as executor:
            running = executor.submit(worker.start)
            try:
                worker.wait_pull_registered(timeout=20)
                print(f"Purchase order Worker ready on {address}", file=sys.stderr, flush=True)
                running.result()
            finally:
                worker.close()
    finally:
        cache.close()


def interrupt_worker(signum: int, frame: object) -> None:
    raise KeyboardInterrupt


def main() -> int:
    parser = argparse.ArgumentParser(description="Place and manage purchase orders in Dex.")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("worker", help="Run the purchase order Worker")
    for name in ("start", "status", "confirm", "decline", "cancel"):
        command = commands.add_parser(name)
        command.add_argument("purchase_order_number")
        if name in ("confirm", "decline"):
            command.add_argument("--note", required=True)
    args = parser.parse_args()

    try:
        if args.command == "worker":
            signal.signal(signal.SIGTERM, interrupt_worker)
            run_worker()
            return 0
        with open_controller() as controller:
            if args.command == "start":
                result = controller.start(args.purchase_order_number)
            elif args.command == "status":
                result = controller.status(args.purchase_order_number)
            else:
                action = Action(args.command, getattr(args, "note", None))
                result = controller.submit(args.purchase_order_number, action)
        print(json.dumps(asdict(result)))
    except KeyboardInterrupt:
        return 0 if args.command == "worker" else 130
    except (DexServiceError, LookupError, TimeoutError, ValueError) as error:
        print(json.dumps({"error": str(error)}), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
