import argparse
import asyncio
import json
import os
import signal
from dataclasses import asdict
from datetime import timedelta
from hashlib import sha256
from uuid import uuid4

import httpx
from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, DexServiceError,
    FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError,
    FlowStatus, PullWorkerOptions, Registry, RPCInvokeOptions, StartFlowOptions,
    WorkerOptions, open_blob_cache,
)

from .fieldwork import (
    FIELDWORK_QUEUE, Fieldwork, FieldworkFlow, PanelService, StopRequest, fieldwork_id,
    start_fieldwork,
)
from .study import REPORT, STUDY, STUDY_PHASE, STUDY_QUEUE, Study, StudyFlow, study_id


def nonempty(value: str) -> str:
    if not value.strip():
        raise argparse.ArgumentTypeError("value must not be blank")
    return value


def positive_seconds(value: str) -> int:
    seconds = int(value)
    if seconds < 1:
        raise argparse.ArgumentTypeError("polling must be at least one second")
    return seconds


def parser() -> argparse.ArgumentParser:
    cli = argparse.ArgumentParser(description="Start, operate, and read Dex survey jobs.")
    cli.add_argument("--server", default=os.getenv("DEX_SERVER_ADDRESS", "127.0.0.1:8801"))
    cli.add_argument("--cache", default=os.getenv("DEX_BLOB_CACHE", ".dex-blob-cache"))
    actions = cli.add_subparsers(dest="action", required=True)

    worker = actions.add_parser("worker", help="run the Dex worker")
    worker.add_argument("--poll-seconds", type=positive_seconds, default=10)

    start = actions.add_parser("start-study")
    start.add_argument("number", type=nonempty)
    start.add_argument("questionnaire", type=nonempty)
    start.add_argument("kind", choices=("full", "quick"))
    start.add_argument("panels", nargs="+", type=nonempty)
    for action in ("study-state", "study-report"):
        actions.add_parser(action).add_argument("number", type=nonempty)

    start = actions.add_parser("start-fieldwork")
    start.add_argument("number", type=nonempty)
    start.add_argument("panel", type=nonempty)
    start.add_argument("questionnaire", type=nonempty)
    for action in ("fieldwork-state", "stop-fieldwork", "retry-fieldwork"):
        command = actions.add_parser(action)
        command.add_argument("number", type=nonempty)
        if action != "fieldwork-state":
            command.add_argument("--request-id", type=nonempty)
        if action == "stop-fieldwork":
            command.add_argument("--run-id", type=nonempty, help="stop only this attempt")
    return cli


def stable_request(value: Study | Fieldwork) -> str:
    data = json.dumps(asdict(value), sort_keys=True, ensure_ascii=True).encode()
    return sha256(data).hexdigest()


async def run_workers(*workers: AsyncWorker) -> None:
    stopping = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, stopping.set)

    tasks = [asyncio.create_task(worker.start()) for worker in workers]
    ready = asyncio.gather(*(worker.wait_pull_registered(timeout=30) for worker in workers))
    signal_wait = asyncio.create_task(stopping.wait())
    try:
        done, _ = await asyncio.wait(
            (ready, signal_wait, *tasks), return_when=asyncio.FIRST_COMPLETED
        )
        if ready in done:
            await ready
            print("Survey worker ready.", flush=True)
            await asyncio.wait((signal_wait, *tasks), return_when=asyncio.FIRST_COMPLETED)
        for task in tasks:
            if task.done():
                await task
    finally:
        ready.cancel()
        signal_wait.cancel()
        await asyncio.gather(ready, signal_wait, return_exceptions=True)
        await asyncio.gather(*(worker.close() for worker in workers))
        await asyncio.gather(*tasks)


async def study_command(args: argparse.Namespace, client: AsyncClient, flow: StudyFlow) -> dict:
    flow_id = study_id(args.number)
    if args.action == "start-study":
        if not 2 <= len(args.panels) <= 500 or len(set(args.panels)) != len(args.panels):
            raise ValueError("A study requires 2 to 500 distinct panels")
        study = Study(args.number, args.questionnaire, args.kind, args.panels)
        options = StartFlowOptions(
            request_id=stable_request(study), ignore_already_started=True,
            task_queue=STUDY_QUEUE,
        ).with_attribute(STUDY, study).with_attribute(STUDY_PHASE, "starting")
        try:
            run_id = await client.start_flow(flow, flow_id, study, options)
        except FlowAlreadyStartedError:
            raise ValueError(f"Study number {args.number!r} already has different details") from None
        return {"study_number": args.number, "run_id": run_id}

    info = await client.describe_flow(flow_id)
    values = await client.get_attributes(flow_id, STUDY, STUDY_PHASE, REPORT)
    report = values.get(REPORT)
    if args.action == "study-report" and report:
        return asdict(report)
    output = {
        "study": asdict(values[STUDY]),
        "run_id": info.run_id,
        "status": info.status.value,
        "phase": values[STUDY_PHASE],
        "report": asdict(report) if report else None,
    }
    return output


async def fieldwork_command(
    args: argparse.Namespace, client: AsyncClient, flow: FieldworkFlow,
) -> dict:
    flow_id = fieldwork_id(args.number)
    if args.action == "start-fieldwork":
        job = Fieldwork(args.number, args.panel, args.questionnaire)
        run_id = await start_fieldwork(client, flow, job, stable_request(job))
        return {"fieldwork_number": args.number, "run_id": run_id}

    info = await client.describe_flow(flow_id)
    if args.action == "fieldwork-state":
        attempt = await client.invoke_rpc(flow.read_attempt, flow_id, run_id=info.run_id)
        return dict(asdict(attempt), run_id=info.run_id, status=info.status.value)

    request_id = args.request_id or str(uuid4())
    if args.action == "retry-fieldwork":
        # Resolve the specification in the same run that the caller looked up.
        attempt = await client.invoke_rpc(flow.read_attempt, flow_id, run_id=info.run_id)
        run_id = await start_fieldwork(
            client, flow, attempt.job, f"retry-{request_id}", retry=True,
        )
        return {"fieldwork_number": args.number, "run_id": run_id, "request_id": request_id}

    target_run_id = args.run_id or info.run_id
    accepted = False
    if args.run_id or info.status is FlowStatus.RUNNING:
        try:
            accepted = await client.invoke_rpc(
                flow.request_stop, flow_id, StopRequest("operator"),
                run_id=target_run_id,
                options=RPCInvokeOptions(request_id=f"operator-{request_id}"),
            )
        except (FlowNotActiveOrNotFoundError, FlowClosingError):
            pass
    return {
        "fieldwork_number": args.number,
        "run_id": target_run_id,
        "stop_requested": accepted,
        "request_id": request_id,
    }


async def run(args: argparse.Namespace) -> None:
    base_url = os.getenv("DEX_TEST_SERVICES_URL", "")
    if args.action == "worker" and not base_url:
        raise ValueError("Set DEX_TEST_SERVICES_URL before starting the worker")

    cache = open_blob_cache(BlobCacheConfig(args.cache, 1 << 28))
    try:
        async with httpx.AsyncClient(base_url=base_url, timeout=10) as http:
            interval = timedelta(seconds=getattr(args, "poll_seconds", 10))
            fieldwork = FieldworkFlow(PanelService(http), interval)
            study = StudyFlow(fieldwork, interval)
            registry = Registry([fieldwork, study], allow_async_handlers=True)
            async with AsyncClient(registry, cache, ClientOptions(server_address=args.server)) as client:
                study.bind_client(client)
                if args.action == "worker":
                    workers = [
                        AsyncWorker(registry, cache, WorkerOptions(
                            server_address=args.server,
                            pull=PullWorkerOptions(
                                task_queue=queue, max_concurrent_tasks=64,
                                reserved_rpc_tasks=16,
                            ),
                        ))
                        for queue in (FIELDWORK_QUEUE, STUDY_QUEUE)
                    ]
                    await run_workers(*workers)
                    return
                if "study" in args.action:
                    result = await study_command(args, client, study)
                else:
                    result = await fieldwork_command(args, client, fieldwork)
                print(json.dumps(result, indent=2))
    finally:
        cache.close()


def main() -> None:
    cli = parser()
    try:
        asyncio.run(run(cli.parse_args()))
    except (DexServiceError, ValueError) as exc:
        cli.exit(1, f"Error: {exc}\n")


if __name__ == "__main__":
    main()
