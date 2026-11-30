import argparse
import asyncio
from contextlib import asynccontextmanager
from dataclasses import asdict, dataclass, is_dataclass
from hashlib import sha256
import json
import os
from pathlib import Path
import signal
import sys
from tempfile import TemporaryDirectory
from uuid import uuid4

import grpc
import httpx
from dex import (
    AsyncClient, AsyncWorker, BlobCache, BlobCacheConfig, ClientOptions, DexServiceError,
    FlowClosingError, FlowNotActiveOrNotFoundError, IdReusePolicy, PullWorkerOptions,
    RPCInvokeOptions, Registry, RequestTimeoutError, RpcLockConflictError,
    StartFlowOptions, WorkerOptions, open_blob_cache,
)

from adoption import (
    APP_STATE, AdoptionApplicationFlow, Application, ApplicationState, VisitJobs,
    application_flow_id, application_visit_number,
)
from home_visit import HomeVisitFlow, VISIT_DONE, VISIT_STATE, Visit, VisitService, visit_flow_id


@dataclass
class Runtime:
    registry: Registry
    cache: BlobCache
    client: AsyncClient
    adoption: AdoptionApplicationFlow
    visits: VisitJobs


@asynccontextmanager
async def runtime(address: str, services_url: str):
    cache_root = Path(".dex")
    cache_root.mkdir(exist_ok=True)
    with TemporaryDirectory(prefix="cache-", dir=cache_root) as cache_dir:
        async with httpx.AsyncClient(base_url=services_url, timeout=10) as http:
            visits = VisitJobs(HomeVisitFlow(VisitService(http)))
            adoption = AdoptionApplicationFlow(visits)
            registry = Registry([adoption, visits.flow], allow_async_handlers=True)
            cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
            client = AsyncClient(registry, cache, ClientOptions(server_address=address))
            visits.client = client
            try:
                yield Runtime(registry, cache, client, adoption, visits)
            finally:
                await client.close()
                cache.close()


async def serve(app: Runtime, address: str) -> None:
    worker = AsyncWorker(
        app.registry, app.cache,
        WorkerOptions(server_address=address, pull=PullWorkerOptions(max_concurrent_tasks=16)),
    )
    loop = asyncio.get_running_loop()
    stopping = asyncio.Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, stopping.set)
    worker_task = asyncio.create_task(worker.start())
    stop_task = asyncio.create_task(stopping.wait())
    try:
        await worker.wait_pull_registered(timeout=30)
        print(f"Shelter worker ready on {address}", flush=True)
        await asyncio.wait((worker_task, stop_task), return_when=asyncio.FIRST_COMPLETED)
    finally:
        stop_task.cancel()
        await worker.close()
        await worker_task


def stable_request(prefix: str, record: Application | Visit) -> str:
    payload = json.dumps(asdict(record), sort_keys=True, ensure_ascii=True)
    return f"{prefix}:{sha256(payload.encode()).hexdigest()}"


async def retry_command(operation):
    for attempt in range(8):
        try:
            return await operation()
        except DexServiceError as error:
            retryable = isinstance(error, (RpcLockConflictError, RequestTimeoutError)) or error.code in {
                grpc.StatusCode.UNAVAILABLE, grpc.StatusCode.DEADLINE_EXCEEDED,
            }
            if not retryable or attempt == 7:
                raise
            await asyncio.sleep(min(0.05 * 2**attempt, 0.8))


async def apply_action(app: Runtime, args: argparse.Namespace) -> str:
    flow_id = application_flow_id(args.application_number)
    options = RPCInvokeOptions(request_id=f"{args.command}:{args.request_id or uuid4()}")
    try:
        if args.command == "withdraw":
            return await retry_command(
                lambda: app.client.invoke_rpc(app.adoption.withdraw, flow_id, options=options)
            )
        return await retry_command(
            lambda: app.client.invoke_rpc(app.adoption.decide, flow_id, args.decision, options=options)
        )
    except (FlowClosingError, FlowNotActiveOrNotFoundError):
        return (await app.client.get_attributes(flow_id, APP_STATE))[APP_STATE].status


async def run_command(app: Runtime, args: argparse.Namespace):
    match args.command:
        case "start":
            application = Application(args.application_number, args.applicant, args.animal)
            state = ApplicationState(application, application_visit_number(args.application_number))
            options = StartFlowOptions(
                request_id=stable_request("application", application),
                ignore_already_started=True, id_reuse_policy=IdReusePolicy.DISALLOW,
            ).with_attribute(APP_STATE, state)
            flow_id = application_flow_id(args.application_number)
            run_id = await retry_command(
                lambda: app.client.start_flow(app.adoption, flow_id, application, options)
            )
            return {"flow_id": flow_id, "run_id": run_id, "visit_number": state.visit_number}
        case "status":
            flow_id = application_flow_id(args.application_number)
            return (await app.client.get_attributes(flow_id, APP_STATE))[APP_STATE]
        case "withdraw" | "decide":
            return {"result": await apply_action(app, args)}
        case "start-visit":
            visit = Visit(args.visit_number, args.application_number, args.applicant, args.animal)
            run_id = await retry_command(
                lambda: app.visits.start(visit, stable_request("standalone-visit", visit))
            )
            return {"flow_id": visit_flow_id(args.visit_number), "run_id": run_id}
        case "visit-status":
            flow_id = visit_flow_id(args.visit_number)
            return (await app.client.get_attributes(flow_id, VISIT_STATE))[VISIT_STATE]
        case "stop-visit":
            snapshot = await app.visits.read(args.visit_number, args.run_id)
            request_id = f"operator-stop:{args.request_id or uuid4()}"
            await retry_command(lambda: app.visits.stop(
                args.visit_number, snapshot.run_id, "operator", request_id,
            ))
            return await app.visits.read(args.visit_number, snapshot.run_id)
        case "retry-visit":
            snapshot = await app.visits.read(args.visit_number)
            visit = snapshot.state.visit
            request_id = f"retry-visit:{args.request_id or uuid4()}"
            if snapshot.state.start_request_id == request_id:
                return {"flow_id": visit_flow_id(visit.visit_number), "run_id": snapshot.run_id}
            if snapshot.state.status not in VISIT_DONE:
                raise ValueError("The current home visit is still active")
            if visit.application_run_id:
                flow_id = application_flow_id(visit.application_number)
                state = (await app.client.get_attributes(flow_id, APP_STATE))[APP_STATE]
                if state.status not in {"approved", "declined"}:
                    raise ValueError("A visit attached to an application can be retried after approval or decline")
            run_id = await retry_command(lambda: app.visits.start(visit, request_id, retry=True))
            return {"flow_id": visit_flow_id(args.visit_number), "run_id": run_id}
    raise AssertionError(f"Unsupported command {args.command!r}")


def nonempty(value: str) -> str:
    if not value.strip():
        raise argparse.ArgumentTypeError("Expected a nonempty value")
    return value


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Shelter adoption and home-visit controller")
    parser.add_argument("--dex-address", default=os.environ.get("DEX_ADDRESS", "127.0.0.1:8801"))
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("worker", help="Run the Dex worker")
    start = commands.add_parser("start", help="Start an adoption application")
    start.add_argument("application_number", type=nonempty)
    start.add_argument("applicant", type=nonempty)
    start.add_argument("animal", type=nonempty)
    for command in ("status", "withdraw", "decide"):
        action = commands.add_parser(command)
        action.add_argument("application_number", type=nonempty)
        if command != "status":
            action.add_argument("--request-id", type=nonempty)
        if command == "decide":
            action.add_argument("decision", choices=("approved", "declined"))
    for command in ("start-visit", "visit-status", "stop-visit", "retry-visit"):
        action = commands.add_parser(command)
        action.add_argument("visit_number", type=nonempty)
        if command == "start-visit":
            action.add_argument("--application-number", type=nonempty)
            action.add_argument("--applicant", type=nonempty)
            action.add_argument("--animal", type=nonempty)
        if command == "stop-visit":
            action.add_argument("--run-id", default="")
        if command in ("stop-visit", "retry-visit"):
            action.add_argument("--request-id", type=nonempty)
    return parser.parse_args()


async def main() -> None:
    args = parse_args()
    url = os.environ.get("DEX_TEST_SERVICES_URL", "")
    if args.command == "worker" and not url:
        raise ValueError("Set DEX_TEST_SERVICES_URL before starting the worker")
    async with runtime(args.dex_address, url) as app:
        if args.command == "worker":
            await serve(app, args.dex_address)
        else:
            async with asyncio.timeout(30):
                result = await run_command(app, args)
            print(json.dumps(asdict(result) if is_dataclass(result) else result))


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except (DexServiceError, TimeoutError, ValueError) as error:
        sys.exit(str(error) or type(error).__name__)
