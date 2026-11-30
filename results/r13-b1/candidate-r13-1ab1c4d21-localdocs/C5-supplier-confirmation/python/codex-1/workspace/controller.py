"""CLI and Python controller for the purchase order Flow."""

import argparse
import asyncio
import json
import os
import signal
import sys
from dataclasses import asdict
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
from time import monotonic
from uuid import uuid4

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
    RpcLockConflictError,
    StartFlowOptions,
    WorkerOptions,
    open_blob_cache,
)

from order_archive import OrderArchive
from purchase_order import (
    DECISION,
    FULFILMENT,
    ActionReceipt,
    Decision,
    Order,
    PurchaseOrderFlow,
    SupplierReply,
    order_view,
    supplier_note,
)


def order_number(raw: str) -> str:
    number = raw.strip()
    if not 1 <= len(number) <= 128 or not number.isprintable():
        raise ValueError("Use a printable purchase order number of 1 to 128 characters.")
    return number


def flow_id(number: str) -> str:
    return f"purchase-order-{sha256(number.encode()).hexdigest()}"


class PurchaseOrderController:
    def __init__(
        self, client: AsyncClient, flow: PurchaseOrderFlow, archive: OrderArchive
    ) -> None:
        self.client = client
        self.flow = flow
        self.archive = archive

    async def start(self, number: str) -> dict:
        number = order_number(number)
        if await asyncio.to_thread(self.archive.read, number) is not None:
            raise ValueError(f"Purchase order {number} already has an archived outcome.")
        identifier = flow_id(number)
        run_id = await self.client.start_flow(
            self.flow,
            identifier,
            Order(number),
            StartFlowOptions(
                id_reuse_policy=IdReusePolicy.DISALLOW,
                request_id="place-order",
                ignore_already_started=True,
            ).with_attribute(DECISION, Decision()),
        )
        return {"purchase_order_number": number, "flow_id": identifier, "run_id": run_id}

    async def confirm(
        self, number: str, note: str, *, request_id: str | None = None
    ) -> ActionReceipt:
        reply = SupplierReply(supplier_note(note))
        return await self._act(number, self.flow.confirm_order, reply, request_id)

    async def decline(
        self, number: str, note: str, *, request_id: str | None = None
    ) -> ActionReceipt:
        reply = SupplierReply(supplier_note(note))
        return await self._act(number, self.flow.decline_order, reply, request_id)

    async def cancel(self, number: str, *, request_id: str | None = None) -> ActionReceipt:
        return await self._act(number, self.flow.cancel_order, None, request_id)

    async def status(self, number: str) -> dict:
        number = order_number(number)
        try:
            values = await self.client.get_attributes(flow_id(number), DECISION, FULFILMENT)
        except FlowNotFoundError:
            archived = await asyncio.to_thread(self.archive.read, number)
            if archived is None:
                raise
            return archived
        return order_view(Order(number), values[DECISION], values.get(FULFILMENT))

    async def _act(self, number, method, payload, request_id) -> ActionReceipt:
        number = order_number(number)
        options = RPCInvokeOptions(request_id=f"{method.__name__}:{request_id or uuid4()}")
        retry_until = monotonic() + 3
        backoff = 0.005
        while True:
            try:
                return await self.client.invoke_rpc(
                    method, flow_id(number), payload, options=options
                )
            except RpcLockConflictError:
                if monotonic() >= retry_until:
                    raise
                await asyncio.sleep(backoff)
                backoff = min(backoff * 2, 0.1)
            except (FlowClosingError, FlowNotActiveOrNotFoundError):
                state = await self.status(number)
                if state["status"] == "waiting":
                    raise
                return ActionReceipt(False, f"The purchase order is {state['status']}.")


async def run_worker(registry, cache, address: str) -> None:
    worker = AsyncWorker(
        registry,
        cache,
        WorkerOptions(server_address=address, pull=PullWorkerOptions(max_concurrent_tasks=8)),
    )
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for signum in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(signum, stop.set)

    worker_task = asyncio.create_task(worker.start())
    ready_task = asyncio.create_task(worker.wait_pull_registered(timeout=30))
    stop_task = asyncio.create_task(stop.wait())
    try:
        await asyncio.wait(
            (ready_task, worker_task, stop_task), return_when=asyncio.FIRST_COMPLETED
        )
        if stop_task.done() or worker_task.done():
            return
        await ready_task
        print(f"Purchase order Worker ready at {address}", flush=True)
        await asyncio.wait((worker_task, stop_task), return_when=asyncio.FIRST_COMPLETED)
    finally:
        for task in (ready_task, stop_task):
            task.cancel()
        await asyncio.gather(ready_task, stop_task, return_exceptions=True)
        await worker.close()
        await worker_task
        for signum in (signal.SIGINT, signal.SIGTERM):
            loop.remove_signal_handler(signum)


async def run(args: argparse.Namespace) -> None:
    archive = OrderArchive(args.archive)
    if args.command == "worker":
        base_url = os.environ.get("DEX_TEST_SERVICES_URL", "").rstrip("/")
        if not base_url:
            raise ValueError("Set DEX_TEST_SERVICES_URL before starting the Worker.")
        archive.initialize()
        flow = PurchaseOrderFlow(base_url, archive)
    else:
        flow = PurchaseOrderFlow("", archive)

    registry = Registry([flow], allow_async_handlers=True)
    with TemporaryDirectory(prefix=".dex-cache-", dir=Path.cwd()) as directory:
        cache = open_blob_cache(BlobCacheConfig(directory, 16 * 1024**2))
        try:
            if args.command == "worker":
                await run_worker(registry, cache, args.dex_address)
                return
            client = AsyncClient(registry, cache, ClientOptions(server_address=args.dex_address))
            try:
                controller = PurchaseOrderController(client, flow, archive)
                if args.command in ("start", "status"):
                    result = await getattr(controller, args.command)(args.number)
                else:
                    payload = [args.note] if args.command in ("confirm", "decline") else []
                    receipt = await getattr(controller, args.command)(
                        args.number, *payload, request_id=args.request_id
                    )
                    result = asdict(receipt)
                print(json.dumps(result))
            finally:
                await client.close()
        finally:
            cache.close()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dex-address", default=os.getenv("DEX_ADDRESS", "127.0.0.1:8801"))
    parser.add_argument(
        "--archive",
        type=Path,
        default=Path(os.getenv("PURCHASE_ORDER_ARCHIVE", ".purchase-orders/outcomes.sqlite3")),
    )
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("worker", help="Run the Dex Worker.")
    for name in ("start", "status", "confirm", "decline", "cancel"):
        command = commands.add_parser(name)
        command.add_argument("number", metavar="PURCHASE_ORDER_NUMBER")
        if name in ("confirm", "decline"):
            command.add_argument("note")
        if name in ("confirm", "decline", "cancel"):
            command.add_argument("--request-id", help="Reuse for retries of the same action.")
    args = parser.parse_args()
    try:
        asyncio.run(run(args))
    except (DexServiceError, TimeoutError, ValueError) as error:
        print(json.dumps({"error": str(error)}), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
