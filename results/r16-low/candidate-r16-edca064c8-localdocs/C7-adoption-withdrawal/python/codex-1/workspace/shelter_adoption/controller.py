import argparse
import asyncio
import json
import os
import signal
import sys
from dataclasses import asdict
from typing import Awaitable, Callable, TypeVar
from uuid import uuid4

import httpx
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
    PullWorkerOptions,
    Registry,
    RpcLockConflictError,
    WorkerOptions,
    open_blob_cache,
)

from .application import (
    AdoptionApplicationFlow,
    AdoptionRequest,
    application_flow_id,
    read_application,
    request_key,
    start_application,
)
from .visit import (
    VISIT_RESULTS,
    HomeVisitFlow,
    VisitJobs,
    VisitRequest,
    VisitRun,
    VisitService,
    visit_flow_id,
)

T = TypeVar("T")


async def retry_lock_conflict(call: Callable[[], Awaitable[T]]) -> T:
    for delay in (0.025, 0.05, 0.1, 0.2, 0.4, 0.8):
        try:
            return await call()
        except RpcLockConflictError:
            await asyncio.sleep(delay)
    return await call()


async def run_worker(worker: AsyncWorker) -> None:
    loop = asyncio.get_running_loop()
    stopping = asyncio.Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, stopping.set)
    worker_task = asyncio.create_task(worker.start())
    ready = asyncio.create_task(worker.wait_pull_registered(timeout=30))
    shutdown = asyncio.create_task(stopping.wait())
    try:
        done, _ = await asyncio.wait((worker_task, ready, shutdown), return_when=asyncio.FIRST_COMPLETED)
        if worker_task in done:
            await worker_task
            return
        if shutdown in done:
            return
        await ready
        print("Dex worker ready", flush=True)
        done, _ = await asyncio.wait((worker_task, shutdown), return_when=asyncio.FIRST_COMPLETED)
        if worker_task in done:
            await worker_task
    finally:
        ready.cancel()
        shutdown.cancel()
        await asyncio.gather(ready, shutdown, return_exceptions=True)
        await worker.close()
        await worker_task
        for sig in (signal.SIGINT, signal.SIGTERM):
            loop.remove_signal_handler(sig)


async def dispatch(
    args: argparse.Namespace,
    address: str,
    registry: Registry,
    cache: BlobCache,
    visits: VisitJobs,
    applications: AdoptionApplicationFlow,
) -> dict[str, object] | None:
    client = visits.client
    command = args.command
    if command == "worker":
        worker = AsyncWorker(
            registry, cache,
            WorkerOptions(server_address=address, pull=PullWorkerOptions(max_concurrent_tasks=16)),
        )
        await run_worker(worker)
        return None

    if command == "start-application":
        request = AdoptionRequest(args.application_number, args.applicant, args.animal)
        run_id = await start_application(client, applications, request)
        return {"application_number": request.application_number, "run_id": run_id}
    if command == "application-status":
        return await read_application(client, args.application_number)

    if command in {"withdraw", "approve", "decline"}:
        flow_id = application_flow_id(args.application_number)
        try:
            if command == "withdraw":
                status = await retry_lock_conflict(
                    lambda: client.invoke_rpc(applications.withdraw_application, flow_id)
                )
            else:
                status = await retry_lock_conflict(
                    lambda: client.invoke_rpc(
                        applications.submit_counselor_decision, flow_id, command == "approve"
                    )
                )
        except (FlowClosingError, FlowNotActiveOrNotFoundError):
            return await read_application(client, args.application_number)
        return {"application_number": args.application_number, "status": status}

    if command == "start-visit":
        request = VisitRequest(args.visit_number, args.application_number, args.applicant, args.animal)
        return asdict(await visits.start(request, request_key("visit", request)))

    info = await client.describe_flow(visit_flow_id(args.visit_number))
    ref = VisitRun(args.visit_number, info.run_id)
    if command == "stop-visit":
        status = "closing"
        if info.status == FlowStatus.RUNNING:
            status = await retry_lock_conflict(lambda: visits.stop(ref, f"staff-stop:{ref.run_id}"))
        if status == "closing":
            status = (await visits.read(ref)).status
        return {**asdict(ref), "status": status}

    snapshot = await visits.read(ref)
    if command == "retry-visit":
        request_id = f"retry-visit:{args.request_id or uuid4()}"
        if snapshot.start_request_id == request_id:
            return asdict(ref)
        if snapshot.status not in VISIT_RESULTS:
            raise ValueError(f"Visit {ref.visit_number} needs a confirmed final result before retry")
        return asdict(await visits.start(snapshot.request, request_id, retry=True))

    if command == "visit-status":
        return {
            **asdict(snapshot.request),
            "run_id": ref.run_id,
            "status": snapshot.status,
            "dex_status": info.status.value,
        }
    raise ValueError(f"Unsupported command {command}")


async def run(args: argparse.Namespace) -> dict[str, object] | None:
    address = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")
    service_url = os.environ["DEX_TEST_SERVICES_URL"]
    cache_path = os.environ.get("DEX_BLOB_CACHE_DIR", ".dex-blob-cache")
    async with httpx.AsyncClient(base_url=service_url, timeout=10) as http:
        visits = VisitJobs(HomeVisitFlow(VisitService(http)))
        applications = AdoptionApplicationFlow(visits)
        registry = Registry([visits.flow, applications], allow_async_handlers=True)
        cache = open_blob_cache(BlobCacheConfig(cache_path, 64 << 20))
        try:
            client = AsyncClient(registry, cache, ClientOptions(server_address=address))
            visits.client = client
            try:
                return await dispatch(args, address, registry, cache, visits, applications)
            finally:
                await client.close()
        finally:
            cache.close()


def nonempty(value: str) -> str:
    if not value.strip():
        raise argparse.ArgumentTypeError("value must not be empty")
    return value


def parser() -> argparse.ArgumentParser:
    root = argparse.ArgumentParser(description="Run or operate the shelter adoption workflows")
    commands = root.add_subparsers(dest="command", required=True)
    commands.add_parser("worker", help="run the Dex Worker")
    application = commands.add_parser("start-application", help="submit an adoption application")
    application.add_argument("application_number", type=nonempty)
    application.add_argument("applicant", type=nonempty)
    application.add_argument("animal", type=nonempty)
    for command in ("application-status", "withdraw", "approve", "decline"):
        commands.add_parser(command).add_argument("application_number", type=nonempty)

    visit = commands.add_parser("start-visit", help="start an independent home visit")
    visit.add_argument("visit_number", type=nonempty)
    visit.add_argument("--application-number", type=nonempty)
    visit.add_argument("--applicant", type=nonempty)
    visit.add_argument("--animal", type=nonempty)
    for command in ("visit-status", "stop-visit", "retry-visit"):
        subcommand = commands.add_parser(command)
        subcommand.add_argument("visit_number", type=nonempty)
        if command == "retry-visit":
            subcommand.add_argument("--request-id", type=nonempty)
    return root


def main() -> None:
    args = parser().parse_args()
    try:
        result = asyncio.run(run(args))
    except KeyError as error:
        if error.args != ("DEX_TEST_SERVICES_URL",):
            raise
        print("Set DEX_TEST_SERVICES_URL to the provided home visit service's base URL.", file=sys.stderr)
        raise SystemExit(1) from None
    except (DexServiceError, ValueError) as error:
        print(error, file=sys.stderr)
        raise SystemExit(1) from None
    if result is not None:
        print(json.dumps(result))
