"""Run the Dex Worker or control a visa application from a trusted caller."""

import argparse
import asyncio
import hashlib
import json
import os
import signal
import sys
from collections.abc import AsyncIterator
from dataclasses import asdict
from datetime import timedelta
from pathlib import Path
from urllib.parse import quote
from uuid import uuid4

import httpx
from dex import (
    AsyncClient, AsyncWorker, AttributeMatch, BlobCache, BlobCacheConfig, ClientOptions,
    DexServiceError, FlowClosingError, FlowNotActiveOrNotFoundError,
    FlowNotFoundError, FlowTimeoutHandlerOptions, FlowTimeoutPolicy, IdReusePolicy,
    LongPollTimeoutError, PullWorkerOptions, Registry, RequestTimeoutError,
    RpcLockConflictError, StartFlowOptions, WaitForAttributeOptions,
    WorkerOptions, open_blob_cache,
)

from visa_flow import (
    APPLICATION, APPLICATION_LIMIT, REVISION, STATE, STATE_LOCK, TERMINAL,
    ApplicationState, PickupResult, VisaApplication, VisaApplicationFlow,
)


def flow_id_for(application_number: str) -> str:
    return f"visa-{quote(application_number, safe='')}"


class VisaController:
    def __init__(self, client: AsyncClient, flow: VisaApplicationFlow) -> None:
        self.client = client
        self.flow = flow

    async def start(self, application: VisaApplication) -> str:
        if not application.application_number.strip() or not application.traveler.strip():
            raise ValueError("Application number and traveler are required")
        if any(not isinstance(document, str) for document in application.documents):
            raise ValueError("Documents must be a list of strings")
        flow_id = flow_id_for(application.application_number)
        payload = json.dumps(asdict(application), sort_keys=True).encode()
        options = (
            StartFlowOptions(
                timeout=APPLICATION_LIMIT,
                timeout_policy=FlowTimeoutPolicy.HANDLER,
                timeout_handler_options=FlowTimeoutHandlerOptions(lock_attributes=STATE_LOCK),
                id_reuse_policy=IdReusePolicy.DISALLOW,
                ignore_already_started=True,
                request_id=hashlib.sha256(payload).hexdigest(),
            )
            .with_attribute(APPLICATION, application)
            .with_attribute(STATE, ApplicationState(application.application_number))
            .with_attribute(REVISION, 1)
        )
        return await self.client.start_flow(self.flow, flow_id, application, options)

    async def select_pickup(self, application_number: str, slot: str) -> PickupResult:
        slot = slot.strip()
        if not slot:
            raise ValueError("A pickup slot is required")
        flow_id = flow_id_for(application_number)
        for attempt in range(7):
            try:
                return await self.client.invoke_rpc(self.flow.select_pickup, flow_id, slot)
            except RpcLockConflictError:
                if attempt == 6:
                    raise
                await asyncio.sleep(0.1 * 2 ** attempt)
            except (FlowClosingError, FlowNotActiveOrNotFoundError):
                state, _ = await self._snapshot(application_number)
                accepted = state.status == "completed" and state.pickup_slot == slot
                return PickupResult(accepted, state.status, state.pickup_slot)
        raise AssertionError("Pickup retry loop exhausted")

    async def get(self, application_number: str) -> ApplicationState:
        state, _ = await self._snapshot(application_number)
        return state

    async def watch(self, application_number: str) -> AsyncIterator[ApplicationState]:
        state, revision = await self._snapshot(application_number)
        yield state
        while state.status not in TERMINAL:
            closed = False
            try:
                await self.client.wait_for_attribute_match(
                    flow_id_for(application_number),
                    REVISION,
                    AttributeMatch.greater_than(revision),
                    WaitForAttributeOptions(request_timeout=timedelta(seconds=30)),
                )
            except (LongPollTimeoutError, RequestTimeoutError):
                continue
            except (FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError):
                closed = True
            state, current_revision = await self._snapshot(application_number)
            if current_revision > revision:
                yield state
            if closed:
                return
            revision = current_revision

    async def _snapshot(self, application_number: str) -> tuple[ApplicationState, int]:
        values = await self.client.get_attributes(flow_id_for(application_number), STATE, REVISION)
        return values[STATE], values[REVISION]


async def run_worker(registry: Registry, cache: BlobCache, address: str) -> None:
    graph = Path(".dex/VisaApplicationFlow.json")
    worker = AsyncWorker(
        registry,
        cache,
        WorkerOptions(
            server_address=address,
            flow_definition_paths=(graph,) if graph.is_file() else (),
            pull=PullWorkerOptions(app_worker_id=f"visa-{uuid4()}", max_concurrent_tasks=8),
        ),
    )
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, stop.set)
    worker_task = asyncio.create_task(worker.start())
    stop_task = asyncio.create_task(stop.wait())
    ready_task = asyncio.create_task(worker.wait_pull_registered(timeout=30))
    try:
        done, _ = await asyncio.wait(
            (worker_task, stop_task, ready_task), return_when=asyncio.FIRST_COMPLETED,
        )
        if ready_task in done and not stop.is_set() and not worker_task.done():
            await ready_task
            print("Visa Worker is ready", flush=True)
            await asyncio.wait((worker_task, stop_task), return_when=asyncio.FIRST_COMPLETED)
    finally:
        ready_task.cancel()
        stop_task.cancel()
        await asyncio.gather(ready_task, stop_task, return_exceptions=True)
        await worker.close()
        await worker_task
        for sig in (signal.SIGINT, signal.SIGTERM):
            loop.remove_signal_handler(sig)


def print_json(value: object) -> None:
    print(json.dumps(value, default=str), flush=True)


async def run(args: argparse.Namespace) -> int:
    base_url = os.environ["DEX_TEST_SERVICES_URL"]
    address = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")
    poll_seconds = int(os.environ.get("DEX_CHECK_POLL_SECONDS", "300"))
    if poll_seconds <= 0:
        raise ValueError("DEX_CHECK_POLL_SECONDS must be a positive integer")
    cache_path = Path(".dex/cache")
    cache_path.mkdir(parents=True, exist_ok=True)
    cache = open_blob_cache(BlobCacheConfig(str(cache_path), 1 << 28))
    try:
        async with httpx.AsyncClient(base_url=base_url, timeout=8, trust_env=False) as services:
            flow = VisaApplicationFlow(services, timedelta(seconds=poll_seconds))
            registry = Registry([flow], allow_async_handlers=True)
            if args.command == "worker":
                await run_worker(registry, cache, address)
                return 0
            client = AsyncClient(registry, cache, ClientOptions(server_address=address))
            controller = VisaController(client, flow)
            try:
                if args.command == "start":
                    application = VisaApplication(args.number, args.traveler, args.document)
                    run_id = await controller.start(application)
                    print_json({"flow_id": flow_id_for(args.number), "run_id": run_id})
                elif args.command == "select-pickup":
                    result = await controller.select_pickup(args.number, args.slot)
                    print_json(asdict(result))
                    return 0 if result.accepted else 1
                elif args.command == "get":
                    print_json(asdict(await controller.get(args.number)))
                elif args.command == "watch":
                    async for state in controller.watch(args.number):
                        print_json(asdict(state))
            finally:
                await client.close()
    finally:
        cache.close()
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("worker", help="Run the durable workflow Worker")
    start = commands.add_parser("start", help="Start or replay an application")
    start.add_argument("number")
    start.add_argument("traveler")
    start.add_argument("--document", action="append", default=[])
    pickup = commands.add_parser("select-pickup", help="Select a pickup slot after approval")
    pickup.add_argument("number")
    pickup.add_argument("slot")
    commands.add_parser("get", help="Read committed application state").add_argument("number")
    commands.add_parser("watch", help="Watch committed updates as JSON lines").add_argument("number")
    try:
        return asyncio.run(run(parser.parse_args()))
    except (DexServiceError, KeyError, ValueError) as error:
        print(str(error), file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    sys.exit(main())
