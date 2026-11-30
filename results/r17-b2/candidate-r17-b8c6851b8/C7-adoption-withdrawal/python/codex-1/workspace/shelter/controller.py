import argparse
import asyncio
from contextlib import asynccontextmanager
from dataclasses import asdict
from datetime import timedelta
from hashlib import sha256
import json
import os
from pathlib import Path
import signal
from tempfile import TemporaryDirectory
from uuid import uuid4

import httpx
from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, DexServiceError,
    FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError,
    IdReusePolicy, PullWorkerOptions, Registry, StartFlowOptions,
    WorkerOptions, open_blob_cache,
)

from .adoption import (
    APPLICATION, APPLICATION_STATE, CLAIMED_VISIT, AdoptionApplication,
    Application, ApplicationState, VisitJobs, VisitRun, application_id,
)
from .dex_calls import invoke_action
from .home_visit import HomeVisit, VISIT, VISIT_STATE, Visit, visit_id, visit_options
from .visit_service import VisitService


class Shelter:
    def __init__(self, service: VisitService, poll_interval: timedelta) -> None:
        self.home_visit = HomeVisit(service, poll_interval)
        self.visits = VisitJobs(self.home_visit)
        self.adoption = AdoptionApplication(self.visits, poll_interval)
        self.registry = Registry(
            [self.home_visit, self.adoption], allow_async_handlers=True
        )

    @property
    def client(self) -> AsyncClient:
        return self.visits.client

    async def start_application(self, application: Application) -> dict:
        flow_id = application_id(application.application_number)
        options = StartFlowOptions(
            id_reuse_policy=IdReusePolicy.DISALLOW,
            request_id=request_id("application", application),
        ).with_attribute(APPLICATION, application).with_attribute(
            APPLICATION_STATE, ApplicationState()
        )
        try:
            run_id = await self.client.start_flow(self.adoption, flow_id, application, options)
        except FlowAlreadyStartedError:
            info = await self.client.describe_flow(flow_id)
            attrs = await self.client.get_attributes(flow_id, APPLICATION, run_id=info.run_id)
            if attrs.get(APPLICATION) != application:
                raise ValueError("The application number belongs to a different application")
            run_id = info.run_id
        return {"flow_id": flow_id, "run_id": run_id, **asdict(application)}

    async def application_state(self, number: str) -> dict:
        flow_id = application_id(number)
        info = await self.client.describe_flow(flow_id)
        attrs = await self.client.get_attributes(
            flow_id, APPLICATION, APPLICATION_STATE, CLAIMED_VISIT, run_id=info.run_id
        )
        application = attrs[APPLICATION]
        claimed = attrs.get(CLAIMED_VISIT)
        return {
            **asdict(application),
            **asdict(attrs[APPLICATION_STATE]),
            "visit_number": application.visit().visit_number,
            "visit_run_id": claimed.run_id if claimed else None,
            "run_id": info.run_id,
            "dex_status": info.status.value,
        }

    async def application_action(self, number: str, decision: str | None) -> dict:
        flow_id = application_id(number)
        method = self.adoption.withdraw if decision is None else self.adoption.submit_decision
        try:
            await invoke_action(self.client, method, flow_id, decision, request_id=str(uuid4()))
        except (FlowNotActiveOrNotFoundError, FlowClosingError):
            # A late action reads the final state. A missing number still raises.
            pass
        return await self.application_state(number)

    async def start_visit(self, visit: Visit) -> dict:
        flow_id = visit_id(visit.visit_number)
        try:
            run_id = await self.client.start_flow(
                self.home_visit, flow_id, visit,
                visit_options(visit, request_id("partner-visit", visit)),
            )
        except FlowAlreadyStartedError:
            info = await self.client.describe_flow(flow_id)
            attrs = await self.client.get_attributes(flow_id, VISIT, run_id=info.run_id)
            if attrs.get(VISIT) != visit:
                raise ValueError("The visit number belongs to a different visit")
            run_id = info.run_id
        return {"flow_id": flow_id, "run_id": run_id, **asdict(visit)}

    async def retry_visit(self, number: str, operation_id: str) -> dict:
        flow_id = visit_id(number)
        attrs = await self.client.get_attributes(flow_id, VISIT)
        visit = attrs[VISIT]
        run_id = await self.client.start_flow(
            self.home_visit, flow_id, visit,
            visit_options(visit, f"retry:{operation_id}", retry=True),
        )
        return {"flow_id": flow_id, "run_id": run_id, **asdict(visit)}

    async def visit_state(self, number: str, run_id: str = "") -> dict:
        flow_id = visit_id(number)
        info = await self.client.describe_flow(flow_id, run_id=run_id)
        attrs = await self.client.get_attributes(flow_id, VISIT, VISIT_STATE, run_id=info.run_id)
        state = attrs[VISIT_STATE]
        if info.status.value != "running" and state not in ("pass", "fail", "cancelled"):
            state = "ended_without_result"
        return {
            **asdict(attrs[VISIT]), "status": state, "run_id": info.run_id,
            "dex_status": info.status.value,
        }

    async def stop_visit(self, number: str) -> dict:
        flow_id = visit_id(number)
        info = await self.client.describe_flow(flow_id)
        await self.visits.stop(
            VisitRun(number, info.run_id), f"staff-stop:{info.run_id}"
        )
        return await self.visit_state(number, info.run_id)


def request_id(prefix: str, data: Application | Visit) -> str:
    payload = json.dumps(asdict(data), sort_keys=True).encode()
    return f"{prefix}:{sha256(payload).hexdigest()}"


@asynccontextmanager
async def open_shelter(address: str):
    poll_seconds = int(os.environ.get("DEX_VISIT_POLL_SECONDS", "30"))
    if poll_seconds < 1:
        raise ValueError("DEX_VISIT_POLL_SECONDS must be at least 1")
    base_url = os.environ.get("DEX_TEST_SERVICES_URL", "")
    cache_root = Path(os.environ.get("DEX_BLOB_CACHE", ".dex-blob-cache"))
    cache_root.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix="process-", dir=cache_root) as directory:
        async with httpx.AsyncClient(base_url=base_url, timeout=6, trust_env=False) as http:
            shelter = Shelter(VisitService(http), timedelta(seconds=poll_seconds))
            cache = open_blob_cache(BlobCacheConfig(directory, 1 << 28))
            try:
                shelter.visits.client = AsyncClient(
                    shelter.registry, cache, ClientOptions(server_address=address)
                )
                try:
                    yield shelter, cache
                finally:
                    await shelter.client.close()
            finally:
                cache.close()

async def run_worker(shelter: Shelter, cache, address: str) -> None:
    if not os.environ.get("DEX_TEST_SERVICES_URL"):
        raise ValueError("Set DEX_TEST_SERVICES_URL to the provided visit service base URL")
    worker = AsyncWorker(
        shelter.registry, cache, WorkerOptions(
            server_address=address,
            pull=PullWorkerOptions(
                max_concurrent_tasks=16, reserved_rpc_tasks=4,
                app_worker_id=f"shelter-{uuid4()}",
            ),
        ),
    )
    shutdown = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, shutdown.set)
    worker_task = asyncio.create_task(worker.start())
    stop_task = asyncio.create_task(shutdown.wait())
    ready_task = asyncio.create_task(worker.wait_pull_registered(timeout=30))
    try:
        done, _ = await asyncio.wait(
            (worker_task, ready_task, stop_task), return_when=asyncio.FIRST_COMPLETED
        )
        if ready_task in done:
            await ready_task
            print(f"Worker ready, PID {os.getpid()}, Dex {address}", flush=True)
            await asyncio.wait((worker_task, stop_task), return_when=asyncio.FIRST_COMPLETED)
        if worker_task.done():
            await worker_task
    finally:
        ready_task.cancel()
        stop_task.cancel()
        await asyncio.gather(ready_task, stop_task, return_exceptions=True)
        await worker.close()
        await worker_task


def nonblank(value: str) -> str:
    if not value.strip():
        raise argparse.ArgumentTypeError("Expected a nonempty value")
    return value


def parser() -> argparse.ArgumentParser:
    root = argparse.ArgumentParser(description="Run or operate the shelter adoption workflows")
    root.add_argument("--dex-address", default=os.environ.get("DEX_ADDRESS", "127.0.0.1:8801"))
    sub = root.add_subparsers(dest="command", required=True)
    sub.add_parser("worker", help="Run the Dex pull worker")
    for name in ("start-application", "application-state", "withdraw", "decide"):
        action = sub.add_parser(name)
        action.add_argument("application_number", type=nonblank)
        if name == "start-application":
            action.add_argument("applicant", type=nonblank)
            action.add_argument("animal", type=nonblank)
        if name == "decide":
            action.add_argument("decision", choices=("approved", "declined"))
    for name in ("start-visit", "visit-state", "stop-visit", "retry-visit"):
        action = sub.add_parser(name)
        action.add_argument("visit_number", type=nonblank)
        if name == "start-visit":
            action.add_argument("--application-number", type=nonblank)
            action.add_argument("--applicant", type=nonblank)
            action.add_argument("--animal", type=nonblank)
        if name == "visit-state":
            action.add_argument("--run-id", default="")
        if name == "retry-visit":
            action.add_argument("--request-id", required=True, type=nonblank)
    return root


async def run_command(args: argparse.Namespace) -> None:
    async with open_shelter(args.dex_address) as (shelter, cache):
        if args.command == "worker":
            await run_worker(shelter, cache, args.dex_address)
            return
        async with asyncio.timeout(20):
            match args.command:
                case "start-application":
                    result = await shelter.start_application(
                        Application(args.application_number, args.applicant, args.animal)
                    )
                case "application-state":
                    result = await shelter.application_state(args.application_number)
                case "withdraw" | "decide":
                    result = await shelter.application_action(
                        args.application_number, getattr(args, "decision", None)
                    )
                case "start-visit":
                    result = await shelter.start_visit(Visit(
                        args.visit_number, args.application_number, args.applicant, args.animal
                    ))
                case "visit-state":
                    result = await shelter.visit_state(args.visit_number, args.run_id)
                case "retry-visit":
                    result = await shelter.retry_visit(args.visit_number, args.request_id)
                case "stop-visit":
                    result = await shelter.stop_visit(args.visit_number)
        print(json.dumps(result, ensure_ascii=False))


def main() -> None:
    cli = parser()
    try:
        asyncio.run(run_command(cli.parse_args()))
    except (DexServiceError, ValueError) as exc:
        cli.exit(1, f"{exc}\n")
    except TimeoutError:
        cli.exit(1, "Timed out waiting for Dex. Check the current state before resubmitting.\n")


if __name__ == "__main__":
    main()
