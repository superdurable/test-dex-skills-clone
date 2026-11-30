"""CLI and Python controller for the visa application Flow."""

import argparse
import asyncio
import hashlib
import json
import os
import signal
import sys
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import asdict, dataclass
from datetime import timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4

import httpx
from dex import (
    AsyncClient, AsyncWorker, AttributeMatch, BlobCacheConfig, ClientOptions,
    FlowClosingError, FlowNotActiveOrNotFoundError, FlowTimeoutHandlerOptions,
    FlowTimeoutPolicy, PullWorkerOptions, Registry, RequestTimeoutError,
    RPCInvokeOptions, RpcLockConflictError, StartFlowOptions,
    WaitForAttributeOptions, WorkerOptions, open_blob_cache,
)

from visa_flow import (
    APPLICATION, APPLICATION_LIMIT, REVISION, STATE, STATE_LOCK, Application,
    ApplicationState, PickupReply, Services, VisaApplicationFlow,
)


@dataclass(frozen=True)
class Snapshot:
    revision: int
    application: ApplicationState


class VisaController:
    def __init__(self, client: AsyncClient, flow: VisaApplicationFlow):
        self.client = client
        self.flow = flow

    async def start(self, application: Application) -> str:
        for field in (application.application_number, application.traveler, *application.documents):
            if not isinstance(field, str) or not field.strip():
                raise ValueError("Application number, traveler and any document references must be non-empty strings.")
        options = StartFlowOptions(
            timeout=APPLICATION_LIMIT,
            timeout_policy=FlowTimeoutPolicy.HANDLER,
            timeout_handler_options=FlowTimeoutHandlerOptions(lock_attributes=(STATE_LOCK,)),
            request_id=stable_key("start", asdict(application)),
            ignore_already_started=True,
        ).with_attribute(APPLICATION, application).with_attribute(
            STATE, ApplicationState(application.application_number)
        ).with_attribute(REVISION, 0)
        return await self.client.start_flow(self.flow, application.application_number, application, options)

    async def choose_pickup(self, application_number: str, slot: str) -> PickupReply:
        slot = slot.strip()
        options = RPCInvokeOptions(request_id=str(uuid4()))
        for delay in (0.1, 0.3, 1, 2, 4, None):
            try:
                return await self.client.invoke_rpc(
                    self.flow.choose_pickup, application_number, slot, options=options,
                )
            except RpcLockConflictError:
                if delay is None:
                    raise
                await asyncio.sleep(delay)
            except (FlowClosingError, FlowNotActiveOrNotFoundError):
                current = await self.read(application_number)
                if current.application.pickup_slot == slot:
                    return PickupReply(True, "Pickup slot recorded.")
                return PickupReply(False, "Pickup selection is closed.")

    async def read(self, application_number: str) -> Snapshot:
        values = await self.client.get_attributes(application_number, STATE, REVISION)
        return Snapshot(values[REVISION], values[STATE])

    async def watch(self, application_number: str) -> AsyncIterator[Snapshot]:
        current = await self.read(application_number)
        yield current
        while True:
            try:
                await self.client.wait_for_attribute_match(
                    application_number, REVISION, AttributeMatch.greater_than(current.revision),
                    WaitForAttributeOptions(request_timeout=timedelta(seconds=30)),
                )
            except RequestTimeoutError:
                continue
            except (FlowClosingError, FlowNotActiveOrNotFoundError):
                final = await self.read(application_number)
                if final.revision > current.revision:
                    yield final
                return
            updated = await self.read(application_number)
            if updated.revision > current.revision:
                current = updated
                yield current


def stable_key(operation: str, value: object) -> str:
    canonical = json.dumps(value, sort_keys=True, ensure_ascii=True)
    digest = hashlib.sha256(canonical.encode()).hexdigest()
    return f"{operation}-{digest}"


def registry_for(http: httpx.AsyncClient, poll_seconds: int) -> tuple[VisaApplicationFlow, Registry]:
    if poll_seconds <= 0:
        raise ValueError("VISA_POLL_SECONDS must be a positive integer.")
    flow = VisaApplicationFlow(Services(http), timedelta(seconds=poll_seconds))
    return flow, Registry([flow], allow_async_handlers=True)


@asynccontextmanager
async def connect(address: str) -> AsyncIterator[VisaController]:
    # Client-side registration needs the types and schema. Provider calls run in the worker.
    async with httpx.AsyncClient() as http:
        flow, registry = registry_for(http, 10)
        cache_root = Path(".dex-blob-cache")
        cache_root.mkdir(exist_ok=True)
        with TemporaryDirectory(dir=cache_root, prefix="controller-") as directory:
            cache = open_blob_cache(BlobCacheConfig(directory, 64 << 20))
            try:
                client = AsyncClient(registry, cache, ClientOptions(server_address=address))
                try:
                    yield VisaController(client, flow)
                finally:
                    await client.close()
            finally:
                cache.close()


async def run_worker(address: str, cache_dir: str) -> None:
    base_url = os.environ["DEX_TEST_SERVICES_URL"].rstrip("/") + "/"
    poll_seconds = int(os.environ.get("VISA_POLL_SECONDS", "10"))
    shutdown = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, shutdown.set)

    async with httpx.AsyncClient(base_url=base_url, timeout=8) as http:
        _, registry = registry_for(http, poll_seconds)
        cache = open_blob_cache(BlobCacheConfig(cache_dir, 64 << 20))
        try:
            worker = AsyncWorker(registry, cache, WorkerOptions(
                server_address=address,
                pull=PullWorkerOptions(max_concurrent_tasks=16),
            ))
            worker_task = asyncio.create_task(worker.start())
            stop_task = asyncio.create_task(shutdown.wait())
            try:
                await worker.wait_pull_registered(timeout=30)
                print(f"Visa worker ready at {address} (PID {os.getpid()})", flush=True)
                await asyncio.wait((worker_task, stop_task), return_when=asyncio.FIRST_COMPLETED)
            finally:
                stop_task.cancel()
                await worker.close()
                await worker_task
        finally:
            cache.close()


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dex-address", default=os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801"))
    commands = parser.add_subparsers(dest="command", required=True)
    worker = commands.add_parser("worker", help="Run the Dex worker")
    worker.add_argument("--cache-dir", default=".dex-blob-cache/worker")
    start = commands.add_parser("start", help="Start an application")
    start.add_argument("application_number")
    start.add_argument("traveler")
    start.add_argument("documents", nargs="*")
    pickup = commands.add_parser("choose-pickup", help="Record the traveler's pickup slot")
    pickup.add_argument("application_number")
    pickup.add_argument("slot")
    for command in ("read", "watch"):
        query = commands.add_parser(command)
        query.add_argument("application_number")
    return parser.parse_args()


def emit(value: dict) -> None:
    print(json.dumps(value), flush=True)


async def run_command(args: argparse.Namespace) -> int:
    if args.command == "worker":
        await run_worker(args.dex_address, args.cache_dir)
        return 0
    async with connect(args.dex_address) as controller:
        if args.command == "start":
            application = Application(args.application_number, args.traveler, args.documents)
            run_id = await controller.start(application)
            emit({"application_number": application.application_number, "run_id": run_id})
        elif args.command == "choose-pickup":
            reply = await controller.choose_pickup(args.application_number, args.slot)
            emit(asdict(reply))
            return 0 if reply.accepted else 1
        elif args.command == "read":
            emit(asdict(await controller.read(args.application_number)))
        elif args.command == "watch":
            async for snapshot in controller.watch(args.application_number):
                emit(asdict(snapshot))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(asyncio.run(run_command(parse_args())))
    except KeyboardInterrupt:
        sys.exit(130)
