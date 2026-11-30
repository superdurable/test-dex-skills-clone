import argparse
import asyncio
import hashlib
import json
import os
import signal
from dataclasses import asdict
from datetime import timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4

import httpx
from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, DexServiceError, FlowStatus,
    IdReusePolicy, PullWorkerOptions, Registry, StartFlowOptions, WorkerOptions,
    open_blob_cache,
)

from .fieldwork import FIELDWORK_OUTCOME, FIELDWORK_REQUEST, STOP_REQUESTED, FieldworkFlow
from .jobs import FieldworkConflict, FieldworkJobs, fieldwork_id, study_id
from .models import FieldworkRequest, Panel, StudyRequest
from .provider import PanelService
from .study import STUDY_PROGRESS, STUDY_REPORT, STUDY_REQUEST, StudyFlow


def required_string(value: object, name: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{name} must be a nonempty string")
    return value


def parse_study(data: dict) -> StudyRequest:
    if not isinstance(data, dict):
        raise ValueError("Study input must be a JSON object")
    number = required_string(data.get("study_number"), "study_number")
    questionnaire = required_string(data.get("questionnaire"), "questionnaire")
    kind = data.get("kind")
    if kind not in ("full", "quick"):
        raise ValueError("kind must be full or quick")
    raw_panels = data.get("panels")
    if not isinstance(raw_panels, list) or not 2 <= len(raw_panels) <= 500:
        raise ValueError("A study must have between 2 and 500 panels")
    panels = []
    for entry in raw_panels:
        if isinstance(entry, dict):
            panel_id = required_string(entry.get("panel_id"), "panel_id")
            number_for_panel = required_string(entry.get("fieldwork_number"), "fieldwork_number")
        else:
            panel_id = required_string(entry, "panel_id")
            number_for_panel = f"FW-{number}-{panel_id}"
        panels.append(Panel(panel_id, number_for_panel))
    if len({p.panel_id for p in panels}) != len(panels):
        raise ValueError("Panel IDs must be unique within a study")
    if len({p.fieldwork_number for p in panels}) != len(panels):
        raise ValueError("Fieldwork numbers must be unique within a study")
    return StudyRequest(number, questionnaire, kind, panels)


async def serve_worker(worker: AsyncWorker) -> None:
    loop = asyncio.get_running_loop()
    shutdown = asyncio.Event()
    for signum in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(signum, shutdown.set)

    worker_task = asyncio.create_task(worker.start())
    signal_task = asyncio.create_task(shutdown.wait())
    try:
        await worker.wait_pull_registered(timeout=30)
        print(f"Worker ready (PID {os.getpid()})", flush=True)
        await asyncio.wait((worker_task, signal_task), return_when=asyncio.FIRST_COMPLETED)
    finally:
        signal_task.cancel()
        await worker.close()
        await worker_task
        for signum in (signal.SIGINT, signal.SIGTERM):
            loop.remove_signal_handler(signum)


async def handle(args: argparse.Namespace, jobs: FieldworkJobs, study: StudyFlow) -> dict:
    client = jobs.client
    if args.action == "start-study":
        request = parse_study(json.loads(args.file.read_text(encoding="utf-8")))
        encoded = json.dumps(asdict(request), sort_keys=True).encode()
        request_id = hashlib.sha256(encoded).hexdigest()
        run_id = await client.start_flow(
            study, study_id(request.study_number), request,
            StartFlowOptions(
                id_reuse_policy=IdReusePolicy.DISALLOW,
                ignore_already_started=True,
                request_id=request_id,
            ).with_attribute(STUDY_REQUEST, request),
        )
        return {"study_number": request.study_number, "run_id": run_id}

    if args.action == "get-study":
        flow_id = study_id(args.number)
        info = await client.describe_flow(flow_id)
        values = await client.get_attributes(
            flow_id, STUDY_REQUEST, STUDY_PROGRESS, STUDY_REPORT, run_id=info.run_id,
        )
        request = values[STUDY_REQUEST]
        progress = values.get(STUDY_PROGRESS)
        report = values.get(STUDY_REPORT)
        return {
            "study_number": args.number,
            "kind": request.kind,
            "run_id": info.run_id,
            "status": "completed" if report else info.status.value,
            "progress": asdict(progress) if progress else None,
            "report": asdict(report) if report else None,
        }

    if args.action == "start-fieldwork":
        request = FieldworkRequest(
            required_string(args.number, "fieldwork_number"),
            required_string(args.panel, "panel_id"),
            required_string(args.questionnaire, "questionnaire"),
        )
        run_id = await jobs.start(request, f"direct:{args.request_id or uuid4()}")
        return {"fieldwork_number": args.number, "run_id": run_id}

    flow_id = fieldwork_id(args.number)
    info = await client.describe_flow(flow_id)
    if args.action == "stop-fieldwork":
        cause = await jobs.stop(args.number, info.run_id, "manual")
        return {
            "fieldwork_number": args.number,
            "run_id": info.run_id,
            "stop_requested": cause is not None,
        }

    values = await client.get_attributes(
        flow_id, FIELDWORK_REQUEST, FIELDWORK_OUTCOME, STOP_REQUESTED, run_id=info.run_id,
    )
    request = values[FIELDWORK_REQUEST]
    if args.action == "retry-fieldwork":
        run_id = await jobs.start(
            request, f"retry:{args.request_id or uuid4()}", join_running=False,
        )
        return {"fieldwork_number": args.number, "run_id": run_id}

    outcome = values.get(FIELDWORK_OUTCOME)
    status = outcome.status if outcome else info.status.value
    if outcome is None and info.status is not FlowStatus.RUNNING:
        outcome = await jobs.outcome(args.number, info.run_id)
        status = outcome.status
    return {
        **asdict(request),
        "run_id": info.run_id,
        "status": status,
        "stop_requested": values.get(STOP_REQUESTED),
        "outcome": asdict(outcome) if outcome else None,
    }


def positive_seconds(name: str, default: int) -> timedelta:
    seconds = int(os.environ.get(name, default))
    if seconds < 1:
        raise ValueError(f"{name} must be at least 1")
    return timedelta(seconds=seconds)


async def run(args: argparse.Namespace) -> None:
    worker_mode = args.action == "worker"
    base_url = os.environ.get("DEX_TEST_SERVICES_URL")
    if worker_mode and not base_url:
        raise ValueError("Set DEX_TEST_SERVICES_URL before starting the worker")
    async with httpx.AsyncClient(base_url=base_url or "", timeout=8) as http:
        fieldwork = FieldworkFlow(
            PanelService(http), positive_seconds("PANEL_STATUS_POLL_SECONDS", 3),
        )
        jobs = FieldworkJobs(fieldwork)
        study = StudyFlow(jobs, positive_seconds("STUDY_RECONCILE_SECONDS", 2))
        registry = Registry([fieldwork, study], allow_async_handlers=True)
        cache_root = Path(args.cache_dir)
        cache_root.mkdir(parents=True, exist_ok=True)
        with TemporaryDirectory(prefix="session-", dir=cache_root) as directory:
            cache = open_blob_cache(BlobCacheConfig(directory, 1 << 28))
            try:
                client = AsyncClient(registry, cache, ClientOptions(server_address=args.server))
                jobs.client = client
                try:
                    if worker_mode:
                        worker = AsyncWorker(
                            registry, cache, WorkerOptions(
                                server_address=args.server,
                                pull=PullWorkerOptions(max_concurrent_tasks=64, reserved_rpc_tasks=8),
                            ),
                        )
                        await serve_worker(worker)
                    else:
                        async with asyncio.timeout(30):
                            result = await handle(args, jobs, study)
                        print(json.dumps(result, indent=2))
                finally:
                    await client.close()
            finally:
                cache.close()


def main() -> None:
    parser = argparse.ArgumentParser(description="Run and manage Dex panel studies")
    parser.add_argument("--server", default=os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801"))
    parser.add_argument("--cache-dir", default=os.environ.get("DEX_BLOB_CACHE_DIR", ".dex-blob-cache"))
    commands = parser.add_subparsers(dest="action", required=True)
    commands.add_parser("worker", help="Run the Dex Worker")
    commands.add_parser("start-study").add_argument("file", type=Path)
    commands.add_parser("get-study").add_argument("number")
    start = commands.add_parser("start-fieldwork")
    start.add_argument("number")
    start.add_argument("panel")
    start.add_argument("questionnaire")
    start.add_argument("--request-id")
    commands.add_parser("get-fieldwork").add_argument("number")
    commands.add_parser("stop-fieldwork").add_argument("number")
    retry = commands.add_parser("retry-fieldwork")
    retry.add_argument("number")
    retry.add_argument("--request-id")
    args = parser.parse_args()

    try:
        asyncio.run(run(args))
    except (DexServiceError, FieldworkConflict, OSError, ValueError) as error:
        parser.exit(1, f"{type(error).__name__}: {error}\n")


if __name__ == "__main__":
    main()
