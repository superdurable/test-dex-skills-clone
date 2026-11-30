"""Python and command-line entry points for the purchase order Flow."""

import argparse
import asyncio
import json
import os
import signal
from dataclasses import asdict, dataclass
from datetime import timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4

from dex import (
    AsyncClient,
    AsyncWorker,
    BlobCache,
    BlobCacheConfig,
    ClientOptions,
    DexServiceError,
    FlowClosingError,
    FlowNotActiveOrNotFoundError,
    FlowStatus,
    IdReusePolicy,
    PullWorkerOptions,
    RPCInvokeOptions,
    Registry,
    RpcLockConflictError,
    StartFlowOptions,
    WorkerOptions,
    open_blob_cache,
)

from purchase_order import (
    DECISION,
    FULFILMENT_NUMBER,
    ActionResult,
    Decision,
    Order,
    OrderAction,
    OrderState,
    PurchaseOrderFlow,
)


@dataclass(frozen=True)
class OrderRun:
    purchase_order_number: str
    run_id: str


class PurchaseOrderController:
    def __init__(self, client: AsyncClient, flow: PurchaseOrderFlow) -> None:
        self.client = client
        self.flow = flow

    async def start(self, number: str) -> OrderRun:
        if not number or number != number.strip():
            raise ValueError("provide a nonempty purchase order number without outer whitespace")
        order = Order(number)
        options = StartFlowOptions(
            id_reuse_policy=IdReusePolicy.DISALLOW,
            request_id=f"start:{number}",
            ignore_already_started=True,
        ).with_attribute(DECISION, Decision())
        run_id = await self.client.start_flow(self.flow, number, order, options)
        return OrderRun(number, run_id)

    async def read(self, number: str) -> OrderState:
        values = await self.client.get_attributes(number, DECISION, FULFILMENT_NUMBER)
        return OrderState(
            number,
            values[DECISION],
            values.get(FULFILMENT_NUMBER),
        )

    async def act(
        self, number: str, action: OrderAction, request_id: str | None = None
    ) -> ActionResult:
        action.decision()
        options = RPCInvokeOptions(request_id=request_id or uuid4().hex)
        for delay in (0.02, 0.04, 0.08, 0.16, 0.32, 0.64, None):
            try:
                return await self.client.invoke_rpc(
                    self.flow.submit_action, number, action, options=options
                )
            except RpcLockConflictError:
                if delay is None:
                    raise
                await asyncio.sleep(delay)
            except (FlowClosingError, FlowNotActiveOrNotFoundError):
                state = await self.read(number)
                if state.decision.status == "waiting":
                    raise
                return ActionResult(False, state.decision)
        raise AssertionError("action retry loop ended without a result")

    async def wait(self, number: str, seconds: int) -> OrderState:
        result = await self.client.wait_for_flow(number, timedelta(seconds=seconds))
        if result.status != FlowStatus.COMPLETED:
            raise RuntimeError(f"purchase order run ended with status {result.status.name}")
        return result.single_output(OrderState)


async def serve_worker(registry: Registry, cache: BlobCache, address: str) -> None:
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
    stop_task = asyncio.create_task(stop.wait())
    try:
        await worker.wait_pull_registered(timeout=30)
        print(f"Purchase order Worker ready on Dex at {address} (PID {os.getpid()})", flush=True)
        await asyncio.wait((worker_task, stop_task), return_when=asyncio.FIRST_COMPLETED)
    finally:
        try:
            await worker.close()
            await worker_task
        finally:
            stop_task.cancel()
            for signum in (signal.SIGINT, signal.SIGTERM):
                loop.remove_signal_handler(signum)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("worker", help="run the Dex Worker")
    for name in ("start", "read", "wait", "confirm", "decline", "cancel", "simultaneous"):
        command = commands.add_parser(name)
        command.add_argument("purchase_order_number")
        if name in ("confirm", "decline"):
            command.add_argument("note")
        if name == "simultaneous":
            command.add_argument("confirmation_note")
            command.add_argument("decline_note")
        if name in ("confirm", "decline", "cancel", "simultaneous"):
            command.add_argument("--request-id")
        if name == "wait":
            command.add_argument("--seconds", type=int, default=30)
    return parser.parse_args()


async def run_command(args: argparse.Namespace) -> None:
    address = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")
    services_url = os.environ.get("DEX_TEST_SERVICES_URL", "")
    if args.command == "worker" and not services_url:
        raise ValueError("set DEX_TEST_SERVICES_URL before starting the Worker")

    flow = PurchaseOrderFlow(services_url)
    registry = Registry([flow], allow_async_handlers=True)
    cache_root = Path(__file__).resolve().parent / ".dex-cache"
    cache_root.mkdir(exist_ok=True)
    with TemporaryDirectory(dir=cache_root) as directory:
        cache = open_blob_cache(BlobCacheConfig(directory, 1 << 26))
        try:
            if args.command == "worker":
                await serve_worker(registry, cache, address)
                return

            client = AsyncClient(registry, cache, ClientOptions(server_address=address))
            try:
                controller = PurchaseOrderController(client, flow)
                result = await run_order_command(controller, args)
                print(json.dumps(asdict(result)))
            finally:
                await client.close()
        finally:
            cache.close()


async def run_order_command(
    controller: PurchaseOrderController, args: argparse.Namespace
) -> OrderRun | OrderState | ActionResult:
    number = args.purchase_order_number
    match args.command:
        case "start":
            return await controller.start(number)
        case "read":
            return await controller.read(number)
        case "wait":
            if args.seconds <= 0:
                raise ValueError("--seconds must be positive")
            return await controller.wait(number, args.seconds)
        case "confirm":
            action = OrderAction(confirmation_note=args.note)
        case "decline":
            action = OrderAction(decline_note=args.note)
        case "cancel":
            action = OrderAction(buyer_cancel=True)
        case "simultaneous":
            action = OrderAction(args.confirmation_note, args.decline_note)
        case _:
            raise ValueError(f"unknown command: {args.command}")
    return await controller.act(number, action, args.request_id)


if __name__ == "__main__":
    try:
        asyncio.run(run_command(parse_args()))
    except (DexServiceError, ValueError, RuntimeError, TimeoutError) as error:
        raise SystemExit(str(error)) from error
