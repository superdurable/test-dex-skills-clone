import argparse
import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import asdict
from datetime import timedelta
import json
import os
from pathlib import Path
import signal
import sys
from tempfile import TemporaryDirectory
from uuid import uuid4

import httpx
from dex import (
    AsyncClient, AsyncWorker, BlobCache, BlobCacheConfig, ClientOptions, DexServiceError,
    FlowAlreadyStartedError, PullWorkerOptions, Registry, StartFlowOptions,
    WorkerOptions, open_blob_cache,
)

from .fieldwork import Fieldwork, FieldworkInput, StopRequest, fieldwork_id
from .jobs import FieldworkJobs, request_key
from .panel_service import PanelService
from .study import REPORT, STUDY_REQUEST, Panel, Study, StudyInput, StudyReport, study_id


def nonempty(value: object, name: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{name} must be a nonempty string")
    return value


def read_study(path: Path) -> StudyInput:
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError("Study input must be a JSON object")
    number = nonempty(data.get("study_number"), "study_number")
    questionnaire = nonempty(data.get("questionnaire"), "questionnaire")
    kind = data.get("kind")
    if kind not in ("full", "quick"):
        raise ValueError("kind must be full or quick")
    raw_panels = data.get("panels")
    if not isinstance(raw_panels, list) or not 2 <= len(raw_panels) <= 500:
        raise ValueError("panels must contain 2 to 500 entries")

    panels = []
    for entry in raw_panels:
        if isinstance(entry, str):
            panel_id = nonempty(entry, "panel_id")
            panels.append(Panel(panel_id, f"FW-{number}-{panel_id}"))
        elif isinstance(entry, dict):
            panels.append(Panel(
                nonempty(entry.get("panel_id"), "panel_id"),
                nonempty(entry.get("fieldwork_number"), "fieldwork_number"),
            ))
        else:
            raise ValueError("Each panel must be a panel ID or a panel object")

    if len({panel.panel_id for panel in panels}) != len(panels):
        raise ValueError("Each panel ID must be unique within a study")
    if len({panel.fieldwork_number for panel in panels}) != len(panels):
        raise ValueError("Each fieldwork number must be unique within a study")
    return StudyInput(number, questionnaire, kind, sorted(panels, key=lambda p: p.panel_id))


class Application:
    def __init__(
        self, address: str, panel: PanelService, poll: timedelta, cache: BlobCache
    ) -> None:
        self.fieldwork = Fieldwork(panel, poll)
        self.jobs = FieldworkJobs(self.fieldwork)
        self.study = Study(self.jobs, poll)
        self.registry = Registry([self.fieldwork, self.study], allow_async_handlers=True)
        self.client = AsyncClient(self.registry, cache, ClientOptions(server_address=address))
        self.jobs.client = self.client

    async def start_study(self, request: StudyInput) -> dict[str, str]:
        report = StudyReport(request.study_number, request.kind, "admitting", [], [], [], [])
        options = StartFlowOptions(
            request_id=request_key("start-study", request, request.study_number),
            ignore_already_started=True,
        ).with_attribute(STUDY_REQUEST, request).with_attribute(REPORT, report)
        flow_id = study_id(request.study_number)
        try:
            run_id = await self.client.start_flow(self.study, flow_id, request, options)
        except FlowAlreadyStartedError as error:
            raise ValueError("Study number already exists with different details") from error
        return {"flow_id": flow_id, "run_id": run_id}


@asynccontextmanager
async def open_application(address: str, *, worker: bool) -> AsyncIterator[Application]:
    poll_seconds = int(os.getenv("DEX_POLL_SECONDS", "2"))
    if poll_seconds < 1:
        raise ValueError("DEX_POLL_SECONDS must be a positive integer")
    service_url = os.getenv("DEX_TEST_SERVICES_URL", "")
    if worker and not service_url:
        raise ValueError("DEX_TEST_SERVICES_URL is required for the worker")

    cache_root = Path(".dex-cache")
    cache_root.mkdir(exist_ok=True)
    with TemporaryDirectory(prefix="process-", dir=cache_root) as cache_dir:
        cache = open_blob_cache(BlobCacheConfig(cache_dir, 256 * 1024 * 1024))
        try:
            async with httpx.AsyncClient(
                base_url=service_url, timeout=10.0,
                limits=httpx.Limits(max_connections=128, max_keepalive_connections=64),
            ) as http:
                app = Application(address, PanelService(http), timedelta(seconds=poll_seconds), cache)
                try:
                    yield app
                finally:
                    await app.client.close()
        finally:
            cache.close()


async def run_worker(app: Application, address: str) -> None:
    worker = AsyncWorker(
        app.registry, app.client.blob_cache,
        WorkerOptions(
            server_address=address,
            pull=PullWorkerOptions(max_concurrent_tasks=64, reserved_rpc_tasks=16),
        ),
    )
    shutdown = asyncio.Event()
    loop = asyncio.get_running_loop()
    signals = (signal.SIGINT, signal.SIGTERM)
    for sig in signals:
        loop.add_signal_handler(sig, shutdown.set)
    running = asyncio.create_task(worker.start())
    closing = asyncio.create_task(shutdown.wait())
    try:
        await worker.wait_pull_registered(timeout=30)
        print(f"Dex worker ready at {address}", flush=True)
        await asyncio.wait((running, closing), return_when=asyncio.FIRST_COMPLETED)
    finally:
        try:
            await worker.close()
            await running
        finally:
            closing.cancel()
            await asyncio.gather(closing, return_exceptions=True)
            for sig in signals:
                loop.remove_signal_handler(sig)


def parser() -> argparse.ArgumentParser:
    cli = argparse.ArgumentParser(description="Start and inspect survey studies and fieldwork.")
    cli.add_argument("--dex-address", default=os.getenv("DEX_SERVER_ADDRESS", "127.0.0.1:8801"))
    commands = cli.add_subparsers(dest="command", required=True)
    commands.add_parser("worker", help="Run the Dex worker")
    commands.add_parser("study-start").add_argument("input", type=Path)
    commands.add_parser("study-report").add_argument("study_number")
    start = commands.add_parser("fieldwork-start")
    start.add_argument("fieldwork_number")
    start.add_argument("panel_id")
    start.add_argument("questionnaire")
    start.add_argument("--request-id")
    retry = commands.add_parser("fieldwork-retry")
    retry.add_argument("fieldwork_number")
    retry.add_argument("--request-id")
    for name in ("fieldwork-status", "fieldwork-stop"):
        command = commands.add_parser(name)
        command.add_argument("fieldwork_number")
        command.add_argument("--run-id")
        if name == "fieldwork-stop":
            command.add_argument("--request-id")
    return cli


async def execute(args: argparse.Namespace) -> dict | None:
    async with open_application(args.dex_address, worker=args.command == "worker") as app:
        if args.command == "worker":
            await run_worker(app, args.dex_address)
            return None
        if args.command == "study-start":
            return await app.start_study(read_study(args.input))
        if args.command == "study-report":
            flow_id = study_id(args.study_number)
            info = await app.client.describe_flow(flow_id)
            values = await app.client.get_attributes(flow_id, REPORT)
            return {
                "run_id": info.run_id,
                "dex_status": info.status.value,
                **asdict(values[REPORT]),
            }

        number = nonempty(args.fieldwork_number, "fieldwork_number")
        flow_id = fieldwork_id(number)
        if args.command in ("fieldwork-start", "fieldwork-retry"):
            if args.command == "fieldwork-retry":
                request = (await app.jobs.read_latest(number)).request
            else:
                request = FieldworkInput(
                    number, nonempty(args.panel_id, "panel_id"),
                    nonempty(args.questionnaire, "questionnaire"),
                )
            run_id = await app.jobs.admit(request, args.request_id or uuid4().hex)
            if run_id is None:
                raise ValueError("Fieldwork number is active with different details")
            return {"flow_id": flow_id, "run_id": run_id}
        if args.command == "fieldwork-status":
            if args.run_id:
                view = await app.jobs.read_run(number, args.run_id)
            else:
                view = await app.jobs.read_latest(number)
            return asdict(view)

        run_id = args.run_id or (await app.client.describe_flow(flow_id)).run_id
        status = await app.jobs.stop(
            number, run_id, StopRequest("operator"), token=args.request_id
        )
        return {"flow_id": flow_id, "run_id": run_id, "status": status}


def main() -> None:
    args = parser().parse_args()
    try:
        result = asyncio.run(execute(args))
        if result is not None:
            print(json.dumps(result, indent=2))
    except (DexServiceError, ValueError, OSError, TimeoutError) as error:
        print(str(error), file=sys.stderr)
        raise SystemExit(1) from error


if __name__ == "__main__":
    main()
