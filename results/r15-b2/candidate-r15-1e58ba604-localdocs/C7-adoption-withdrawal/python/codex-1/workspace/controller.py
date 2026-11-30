import argparse
import asyncio
import hashlib
import json
import os
import signal
import sys
from contextlib import asynccontextmanager
from dataclasses import asdict
from pathlib import Path
from uuid import uuid4

import httpx
from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, DexServiceError,
    FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError, IdReusePolicy,
    PullWorkerOptions,
    Registry, StartFlowOptions, WorkerOptions, open_blob_cache,
)

from adoption import (
    STATE, AdoptionApplicationFlow, Application, ApplicationState, VisitJobs,
    application_id, invoke_action,
)
from home_visit import VISIT, VISIT_PROGRESS, HomeVisitFlow, Visit, VisitService, visit_id, visit_options


def request_key(kind: str, value) -> str:
    encoded = json.dumps(asdict(value), sort_keys=True).encode()
    return f"{kind}:{hashlib.sha256(encoded).hexdigest()}"


class Controller:
    def __init__(self, client: AsyncClient, applications: AdoptionApplicationFlow, jobs: VisitJobs):
        self.client = client
        self.applications = applications
        self.jobs = jobs

    async def start_application(self, application: Application) -> dict:
        flow_id = application_id(application.application_number)
        state = ApplicationState(application, application.home_visit().visit_number)
        options = StartFlowOptions(
            request_id=request_key("application", application),
            ignore_already_started=True,
            id_reuse_policy=IdReusePolicy.DISALLOW,
        ).with_attribute(STATE, state)
        run_id = await self.client.start_flow(self.applications, flow_id, application, options)
        return {"flow_id": flow_id, "run_id": run_id, "visit_number": state.visit_number}

    async def application_state(self, number: str) -> dict:
        values = await self.client.get_attributes(application_id(number), STATE)
        return asdict(values[STATE])

    async def decide(self, number: str, approved: bool) -> dict:
        return await self.application_action(number, self.applications.decide, approved)

    async def withdraw(self, number: str) -> dict:
        return await self.application_action(number, self.applications.withdraw)

    async def application_action(self, number: str, method, value=None) -> dict:
        try:
            status = await invoke_action(self.client, method, application_id(number), value)
        except (FlowNotActiveOrNotFoundError, FlowClosingError):
            status = (await self.application_state(number))["status"]
        return {"status": status}

    async def start_visit(self, visit: Visit, *, retry_id: str | None = None) -> dict:
        flow_id = visit_id(visit.visit_number)
        options = visit_options(
            visit, retry_id or request_key("visit", visit), reopen=retry_id is not None
        )
        try:
            run_id = await self.client.start_flow(self.jobs.flow, flow_id, visit, options)
        except FlowAlreadyStartedError:
            if retry_id is not None:
                raise
            claim = await self.jobs.claim_existing(visit)
            if claim is None:
                raise
            run_id = claim.run_id
        return {"flow_id": flow_id, "run_id": run_id}

    async def retry_visit(self, number: str, request_id: str) -> dict:
        values = await self.client.get_attributes(visit_id(number), VISIT)
        return await self.start_visit(values[VISIT], retry_id=f"retry:{request_id}")

    async def visit_state(self, number: str) -> dict:
        flow_id = visit_id(number)
        while True:
            before = await self.client.describe_flow(flow_id)
            values = await self.client.get_attributes(flow_id, VISIT, VISIT_PROGRESS)
            after = await self.client.describe_flow(flow_id)
            if before.run_id == after.run_id and before.status == after.status:
                return {
                    **asdict(values[VISIT]), **asdict(values[VISIT_PROGRESS]),
                    "run_id": after.run_id, "flow_status": after.status.value,
                }

    async def stop_visit(self, number: str) -> dict:
        flow_id = visit_id(number)
        info = await self.client.describe_flow(flow_id)
        try:
            status = await invoke_action(
                self.client, self.jobs.flow.stop_visit, flow_id, run_id=info.run_id
            )
        except (FlowNotActiveOrNotFoundError, FlowClosingError):
            snapshot = await self.jobs.read(number, info.run_id)
            status = snapshot.progress.status
        return {"run_id": info.run_id, "status": status}


@asynccontextmanager
async def runtime(address: str, cache_dir: Path, *, serving: bool = False):
    cache_dir.mkdir(parents=True, exist_ok=True)
    cache = open_blob_cache(BlobCacheConfig(str(cache_dir), 1 << 28))
    try:
        async with httpx.AsyncClient(timeout=10.0, trust_env=False) as http:
            base_url = os.environ["DEX_TEST_SERVICES_URL"] if serving else ""
            visits = HomeVisitFlow(VisitService(http, base_url))
            jobs = VisitJobs(visits)
            applications = AdoptionApplicationFlow(jobs)
            registry = Registry([applications, visits], allow_async_handlers=True)
            client = AsyncClient(registry, cache, ClientOptions(server_address=address))
            jobs.client = client
            try:
                yield Controller(client, applications, jobs), registry, cache
            finally:
                await client.close()
    finally:
        cache.close()


async def serve(address, registry, cache) -> None:
    worker = AsyncWorker(registry, cache, WorkerOptions(
        server_address=address, pull=PullWorkerOptions(max_concurrent_tasks=16, reserved_rpc_tasks=4)
    ))
    loop = asyncio.get_running_loop()
    stopped = asyncio.Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, stopped.set)
    worker_task = asyncio.create_task(worker.start())
    shutdown = asyncio.create_task(stopped.wait())
    try:
        await worker.wait_pull_registered(timeout=30)
        print(f"Shelter worker ready at {address}", flush=True)
        await asyncio.wait((worker_task, shutdown), return_when=asyncio.FIRST_COMPLETED)
    finally:
        shutdown.cancel()
        await worker.close()
        await worker_task


def arguments() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Shelter adoption and home-visit controller")
    parser.add_argument("--dex", default=os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801"))
    parser.add_argument("--cache-dir", type=Path, default=Path(".dex-blob-cache"))
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("worker")
    start = commands.add_parser("start-application")
    start.add_argument("number")
    start.add_argument("applicant")
    start.add_argument("animal")
    for name in ("application-state", "withdraw", "decide"):
        command = commands.add_parser(name)
        command.add_argument("number")
        if name == "decide":
            command.add_argument("decision", choices=("approve", "decline"))
    visit = commands.add_parser("start-visit")
    visit.add_argument("number")
    visit.add_argument("--application-number")
    visit.add_argument("--applicant")
    visit.add_argument("--animal")
    for name in ("visit-state", "stop-visit", "retry-visit"):
        command = commands.add_parser(name)
        command.add_argument("number")
        if name == "retry-visit":
            command.add_argument("--request-id")
    return parser.parse_args()


async def run(args: argparse.Namespace) -> None:
    serving = args.command == "worker"
    async with runtime(args.dex, args.cache_dir, serving=serving) as (controller, registry, cache):
        match args.command:
            case "worker":
                await serve(args.dex, registry, cache)
                return
            case "start-application":
                result = await controller.start_application(Application(
                    args.number, args.applicant, args.animal
                ))
            case "application-state":
                result = await controller.application_state(args.number)
            case "withdraw":
                result = await controller.withdraw(args.number)
            case "decide":
                result = await controller.decide(args.number, args.decision == "approve")
            case "start-visit":
                result = await controller.start_visit(Visit(
                    args.number, args.application_number, args.applicant, args.animal
                ))
            case "visit-state":
                result = await controller.visit_state(args.number)
            case "retry-visit":
                result = await controller.retry_visit(args.number, args.request_id or str(uuid4()))
            case "stop-visit":
                result = await controller.stop_visit(args.number)
        print(json.dumps(result, indent=2))


if __name__ == "__main__":
    try:
        asyncio.run(run(arguments()))
    except (DexServiceError, KeyError) as error:
        print(str(error), file=sys.stderr)
        raise SystemExit(1) from error
