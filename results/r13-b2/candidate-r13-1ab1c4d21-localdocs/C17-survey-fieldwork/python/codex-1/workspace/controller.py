import argparse
import asyncio
import hashlib
import json
import os
import re
import signal
import sys
from dataclasses import asdict
from pathlib import Path
from tempfile import TemporaryDirectory

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, DexServiceError,
    FlowClosingError, FlowNotActiveOrNotFoundError, IdReusePolicy,
    PullWorkerOptions, Registry, RPCInvokeOptions, StartFlowOptions, WorkerOptions,
    open_blob_cache,
)

from fieldwork import JOB, FieldworkFlow, FieldworkRequest, fieldwork_id, start_fieldwork
from panel_service import PanelService
from study import PHASE, REPORT, REQUEST, RESULTS, FieldworkClient, StudyFlow, StudyRequest, study_id


def fingerprint(job: FieldworkRequest | StudyRequest) -> str:
    payload = json.dumps(asdict(job), sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(payload.encode()).hexdigest()


def nonempty(value: str) -> str:
    if not value.strip():
        raise argparse.ArgumentTypeError("value must contain a non-whitespace character")
    return value


def fieldwork_number(value: str) -> str:
    if not re.fullmatch(r"[A-Za-z0-9._~-]+", value) or value in {".", ".."}:
        raise argparse.ArgumentTypeError("fieldwork numbers must be URL-safe path segments")
    return value


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Run survey studies and panel fieldwork.")
    parser.add_argument("--server", default=os.getenv("DEX_SERVER_ADDRESS", "127.0.0.1:8801"))
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("worker", help="Run the Dex worker")
    study_start = commands.add_parser("start-study", help="Start a study")
    study_start.add_argument("study_number", type=nonempty)
    study_start.add_argument("kind", choices=["full", "quick"])
    study_start.add_argument("questionnaire", type=nonempty)
    study_start.add_argument("panels", nargs="+", type=nonempty)
    for name in ("study-status", "study-report"):
        commands.add_parser(name).add_argument("study_number", type=nonempty)

    job_start = commands.add_parser("start-fieldwork", help="Start or join a fieldwork job")
    job_start.add_argument("fieldwork_number", type=fieldwork_number)
    job_start.add_argument("panel_id", type=nonempty)
    job_start.add_argument("questionnaire", type=nonempty)

    commands.add_parser("fieldwork-status").add_argument("fieldwork_number", type=fieldwork_number)
    stop = commands.add_parser("stop-fieldwork", help="Request a provider stop")
    stop.add_argument("fieldwork_number", type=fieldwork_number)
    stop.add_argument("--run-id", help="Stop this specific Dex run")
    retry = commands.add_parser("retry-fieldwork", help="Start a fresh run after fieldwork ends")
    retry.add_argument("fieldwork_number", type=fieldwork_number)
    retry.add_argument("--request-id", required=True, type=nonempty, help="Unique key for this retry")
    args = parser.parse_args()
    if args.command == "start-study":
        if not 2 <= len(args.panels) <= 500:
            parser.error("a study needs 2 to 500 panels")
        if len(set(args.panels)) != len(args.panels):
            parser.error("panel IDs must be unique within a study")
    return args


async def run_worker(worker: AsyncWorker) -> None:
    shutdown = asyncio.Event()
    loop = asyncio.get_running_loop()
    for signum in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(signum, shutdown.set)
    worker_task = asyncio.create_task(worker.start())
    shutdown_task = asyncio.create_task(shutdown.wait())
    try:
        await worker.wait_pull_registered(timeout=30)
        print("Worker ready", flush=True)
        await asyncio.wait((worker_task, shutdown_task), return_when=asyncio.FIRST_COMPLETED)
    finally:
        shutdown_task.cancel()
        await worker.close()
        await worker_task


async def execute(
    args: argparse.Namespace, client: AsyncClient, fieldwork: FieldworkFlow, study: StudyFlow
) -> dict:
    command = args.command
    if command == "start-study":
        request = StudyRequest(args.study_number, args.questionnaire, args.kind, args.panels)
        flow_id = study_id(request.study_number)
        options = StartFlowOptions(
            id_reuse_policy=IdReusePolicy.DISALLOW,
            request_id=f"start:{fingerprint(request)}",
            ignore_already_started=True,
        ).with_attribute(REQUEST, request).with_attribute(PHASE, "launching")
        run_id = await client.start_flow(study, flow_id, request, options)
        return {"flow_id": flow_id, "run_id": run_id}

    if command in {"study-status", "study-report"}:
        flow_id = study_id(args.study_number)
        values = await client.get_attributes(flow_id, REQUEST, PHASE, RESULTS, REPORT)
        report = values.get(REPORT)
        if command == "study-report":
            return {
                "study_number": args.study_number,
                "phase": values[PHASE],
                "report": asdict(report) if report is not None else None,
            }
        return {
            "study": asdict(values[REQUEST]),
            "phase": values[PHASE],
            "panels_settled": len(values.get(RESULTS) or {}),
        }

    flow_id = fieldwork_id(args.fieldwork_number)
    if command == "start-fieldwork":
        request = FieldworkRequest(args.fieldwork_number, args.panel_id, args.questionnaire)
        run_id = await start_fieldwork(client, fieldwork, request, f"start:{fingerprint(request)}")
        return {"flow_id": flow_id, "run_id": run_id}

    if command == "retry-fieldwork":
        previous = await client.get_attributes(flow_id, JOB)
        run_id = await start_fieldwork(
            client, fieldwork, previous[JOB], f"retry:{args.request_id}", retry=True,
        )
        return {"flow_id": flow_id, "run_id": run_id}

    if command == "fieldwork-status":
        view = await client.invoke_rpc(fieldwork.get_fieldwork, flow_id)
        return asdict(view)

    view = await client.invoke_rpc(fieldwork.get_fieldwork, flow_id, run_id=args.run_id or "")
    if view.outcome is not None:
        return {"run_id": view.run_id, "outcome": asdict(view.outcome)}
    try:
        await client.invoke_rpc(
            fieldwork.request_stop, flow_id, run_id=view.run_id,
            options=RPCInvokeOptions(request_id="stop-fieldwork"),
        )
    except (FlowClosingError, FlowNotActiveOrNotFoundError):
        view = await client.invoke_rpc(fieldwork.get_fieldwork, flow_id, run_id=view.run_id)
        if view.outcome is None:
            raise
        return {"run_id": view.run_id, "outcome": asdict(view.outcome)}
    return {"run_id": view.run_id, "stop_requested": True}


async def main(args: argparse.Namespace) -> None:
    service_url = os.environ["DEX_TEST_SERVICES_URL"]
    fieldwork = FieldworkFlow(PanelService(service_url))
    fieldwork_client = FieldworkClient(fieldwork)
    study = StudyFlow(fieldwork_client)
    registry = Registry([fieldwork, study], allow_async_handlers=True)
    cache_root = Path(".local/cache")
    cache_root.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=cache_root) as cache_dir:
        cache = open_blob_cache(BlobCacheConfig(cache_dir, 128 << 20))
        client = AsyncClient(registry, cache, ClientOptions(server_address=args.server))
        fieldwork_client.client = client
        try:
            if args.command == "worker":
                worker = AsyncWorker(
                    registry, cache, WorkerOptions(
                        server_address=args.server,
                        pull=PullWorkerOptions(max_concurrent_tasks=48, reserved_rpc_tasks=8),
                    ),
                )
                await run_worker(worker)
            else:
                async with asyncio.timeout(35):
                    result = await execute(args, client, fieldwork, study)
                print(json.dumps(result, indent=2))
        finally:
            await client.close()
            cache.close()


if __name__ == "__main__":
    try:
        asyncio.run(main(parse_args()))
    except (DexServiceError, KeyError, TimeoutError) as error:
        print(f"{type(error).__name__}: {error}", file=sys.stderr)
        sys.exit(1)
