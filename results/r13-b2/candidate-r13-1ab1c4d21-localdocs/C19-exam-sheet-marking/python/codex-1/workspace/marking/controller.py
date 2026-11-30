import argparse
import asyncio
import json
import os
import random
import signal
from collections.abc import Callable
from dataclasses import asdict
from datetime import timedelta
from pathlib import Path
from typing import Any
from uuid import uuid4

import httpx
from dex import (
    AsyncClient, AsyncWorker, BlobCache, BlobCacheConfig, ClientOptions,
    FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError,
    FlowNotFoundError, IdReusePolicy, PullWorkerOptions, RPCInvokeOptions,
    Registry, RpcLockConflictError, StartFlowOptions, WorkerOptions, open_blob_cache,
)

from .grading import ACTIVE_OPERATION, ATTEMPTS, JOB, RESULT, SCORE_WINDOW, GradingJob
from .models import (
    SLOTS, WAITING_LIMIT, Job, Outcome, Sheet, Work, grade_id, id_for, regrade_dispatcher_id,
    session_id,
)
from .session import ADMITTED, STATE, WAITING, MarkingSession, SessionState


class Controller:
    def __init__(self, http: httpx.AsyncClient, cache: BlobCache, address: str) -> None:
        self.session = MarkingSession(self)
        self.grading = GradingJob(self, http)
        self.registry = Registry([self.session, self.grading], allow_async_handlers=True)
        self.cache = cache
        self.address = address
        self.client = AsyncClient(self.registry, cache, ClientOptions(server_address=address))

    async def call_locked(
        self, method: Callable, flow_id: str, input: Any, *, options: RPCInvokeOptions,
    ) -> Any:
        deadline = asyncio.get_running_loop().time() + 20
        delay = 0.01
        while True:
            try:
                return await self.client.invoke_rpc(method, flow_id, input, options=options)
            except RpcLockConflictError:
                if asyncio.get_running_loop().time() >= deadline:
                    raise
                await asyncio.sleep(random.uniform(delay / 2, delay))
                delay = min(delay * 2, 0.2)

    async def report_grading(self, dispatcher: str, outcome: Outcome) -> None:
        try:
            await self.call_locked(
                self.session.finish_grading, dispatcher, outcome,
                options=RPCInvokeOptions(request_id=f"result-{outcome.operation}"),
            )
        except (FlowClosingError, FlowNotActiveOrNotFoundError):
            state = (await self.client.get_attributes(dispatcher, STATE))[STATE]
            if not state.closed or outcome.operation in state.active:
                raise

    async def serve_worker(self) -> None:
        worker = AsyncWorker(
            self.registry, self.cache,
            WorkerOptions(
                server_address=self.address,
                pull=PullWorkerOptions(
                    max_concurrent_tasks=64, reserved_rpc_tasks=12,
                    app_worker_id=f"marking-{uuid4().hex}",
                    stop_drain_timeout=timedelta(seconds=5),
                ),
            ),
        )
        stop = asyncio.Event()
        loop = asyncio.get_running_loop()
        for sig in (signal.SIGINT, signal.SIGTERM):
            loop.add_signal_handler(sig, stop.set)
        task = asyncio.create_task(worker.start())
        stopping = asyncio.create_task(stop.wait())
        try:
            await worker.wait_pull_registered(timeout=30)
            print("Marking worker ready", flush=True)
            await asyncio.wait((task, stopping), return_when=asyncio.FIRST_COMPLETED)
        finally:
            stopping.cancel()
            await worker.close()
            await task

    async def start_session(self, number: str, sheets: list[Sheet], request_id: str) -> dict:
        validate_identifier(number, "session_number")
        validate_identifier(request_id, "request_id")
        if not 1 <= len(sheets) <= SLOTS + WAITING_LIMIT:
            raise ValueError(f"First batch must contain 1–{SLOTS + WAITING_LIMIT} sheets")
        batch = []
        for index, sheet in enumerate(sheets):
            validate_sheet(sheet)
            operation = id_for("batch", number, request_id, str(index))
            batch.append(Work(operation, Job(number, operation, sheet)))
        payload = json.dumps([asdict(sheet) for sheet in sheets], sort_keys=True)
        options = (
            StartFlowOptions(
                id_reuse_policy=IdReusePolicy.DISALLOW,
                request_id=id_for("start", request_id, payload),
                ignore_already_started=True,
            )
            .with_attribute(STATE, SessionState([work.operation for work in batch[:SLOTS]]))
            .with_attribute(WAITING, batch[SLOTS:])
        )
        try:
            await self.client.start_flow(self.session, session_id(number), batch[:SLOTS], options)
        except FlowAlreadyStartedError:
            return {"status": "session_exists", "session_number": number, "request_id": request_id}
        return {
            "status": "accepted", "session_number": number, "request_id": request_id,
            "grading_numbers": [work.job.grading_number for work in batch],
        }

    async def _admit(self, dispatcher: str, work: Work) -> str:
        options = RPCInvokeOptions(load_attribute_map_instances=(ADMITTED.load(work.operation),))
        try:
            return await self.call_locked(self.session.admit_work, dispatcher, work, options=options)
        except RpcLockConflictError:
            return "retry_later"
        except (FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError):
            receipt_key = ADMITTED.instance(work.operation)
            try:
                values = await self.client.get_attributes(dispatcher, receipt_key)
            except FlowNotFoundError:
                return "unknown_session"
            receipt = values.get(receipt_key)
            if receipt is None:
                return "closed"
            return "accepted" if receipt == work else "request_conflict"

    async def submit(self, number: str, sheet: Sheet, request_id: str) -> dict:
        validate_identifier(number, "session_number")
        validate_identifier(request_id, "request_id")
        validate_sheet(sheet)
        operation = id_for("sheet", number, request_id)
        work = Work(operation, Job(number, operation, sheet))
        status = await self._admit(session_id(number), work)
        reply = {"status": status, "request_id": request_id}
        if status == "accepted":
            reply["grading_number"] = operation
        return reply

    async def session_status(self, number: str) -> dict:
        validate_identifier(number, "session_number")
        try:
            values = await self.client.get_attributes(session_id(number), STATE, WAITING)
        except FlowNotFoundError:
            return {"status": "unknown_session", "session_number": number}
        state = values[STATE]
        return {
            "status": "closed" if state.closed else "open", "session_number": number,
            "graded": state.graded, "grading": len(state.active),
            "waiting": len(values.get(WAITING) or []), "failed": state.failed,
        }

    async def _read_job(self, grading_number: str):
        validate_identifier(grading_number, "grading_number")
        return await self.client.get_attributes(grade_id(grading_number), JOB, RESULT, ACTIVE_OPERATION)

    async def grading_status(self, grading_number: str, operation: str | None = None) -> dict:
        try:
            values = await self._read_job(grading_number)
            job = values[JOB]
            if operation is None:
                result = values[RESULT]
            else:
                validate_identifier(operation, "operation")
                key = ATTEMPTS.instance(operation)
                attempt = await self.client.get_attributes(grade_id(grading_number), key)
                result = attempt.get(key)
                if result is None:
                    return {"status": "attempt_not_started", "operation": operation}
        except FlowNotFoundError:
            return {"status": "unknown_grading_number", "grading_number": grading_number}
        return {**asdict(job), **asdict(result), "operation": operation or values.get(ACTIVE_OPERATION)}

    async def regrade(self, grading_number: str, request_id: str) -> dict:
        validate_identifier(request_id, "request_id")
        try:
            job = (await self._read_job(grading_number))[JOB]
        except FlowNotFoundError:
            return {"status": "unknown_grading_number", "grading_number": grading_number}
        work = Work(id_for("regrade", grading_number, request_id), job, regrade=True)
        status = await self._admit(session_id(job.session_number), work)
        if status in ("closed", "unknown_session"):
            dispatcher = regrade_dispatcher_id(job.session_number)
            options = StartFlowOptions(
                id_reuse_policy=IdReusePolicy.DISALLOW,
                request_id=f"start-{dispatcher}",
                ignore_already_started=True,
            ).with_attribute(STATE, SessionState([], regrades_only=True))
            await self.client.start_flow(self.session, dispatcher, [], options)
            status = await self._admit(dispatcher, work)
        return {
            "status": status, "grading_number": grading_number, "operation": work.operation,
            "request_id": request_id,
        }


def validate_identifier(value: str, field: str) -> None:
    if not isinstance(value, str) or not value.strip() or len(value) > 128 or "\0" in value:
        raise ValueError(f"{field} must contain 1–128 characters and no NUL")


def validate_sheet(sheet: Sheet) -> None:
    validate_identifier(sheet.sheet_id, "sheet_id")
    validate_identifier(sheet.candidate_number, "candidate_number")


def arguments() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Operate the Dex marking application")
    parser.add_argument("--dex-address", default=os.getenv("DEX_ADDRESS", "127.0.0.1:8801"))
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("worker")
    start = commands.add_parser("start")
    start.add_argument("session_number")
    start.add_argument("batch", type=Path, help="JSON file with an array of sheets")
    submit = commands.add_parser("submit")
    submit.add_argument("session_number")
    submit.add_argument("sheet_id")
    submit.add_argument("candidate_number")
    session = commands.add_parser("session")
    session.add_argument("session_number")
    grade = commands.add_parser("grade")
    grade.add_argument("grading_number")
    grade.add_argument("--operation")
    regrade = commands.add_parser("regrade")
    regrade.add_argument("grading_number")
    for command in (start, submit, regrade):
        command.add_argument("--request-id", default=None)
    return parser.parse_args()


async def main(args: argparse.Namespace) -> None:
    worker = args.command == "worker"
    base_url = os.getenv("DEX_TEST_SERVICES_URL")
    if worker and not base_url:
        raise ValueError("DEX_TEST_SERVICES_URL is required to run the worker")
    cache_dir = Path(os.getenv("MARKING_CACHE_DIR", ".dex/blob-cache"))
    cache = open_blob_cache(BlobCacheConfig(str(cache_dir), 1 << 28))
    try:
        async with httpx.AsyncClient(
            base_url=base_url or "",
            timeout=httpx.Timeout(SCORE_WINDOW.total_seconds(), connect=10),
            trust_env=False,
        ) as http:
            controller = Controller(http, cache, args.dex_address)
            try:
                if worker:
                    await controller.serve_worker()
                    return
                request_id = getattr(args, "request_id", None) or uuid4().hex
                match args.command:
                    case "start":
                        body = json.loads(args.batch.read_text())
                        if not isinstance(body, list):
                            raise ValueError("Batch must be a JSON array")
                        output = await controller.start_session(
                            args.session_number, [Sheet(**sheet) for sheet in body], request_id,
                        )
                    case "submit":
                        output = await controller.submit(
                            args.session_number, Sheet(args.sheet_id, args.candidate_number), request_id,
                        )
                    case "session":
                        output = await controller.session_status(args.session_number)
                    case "grade":
                        output = await controller.grading_status(args.grading_number, args.operation)
                    case "regrade":
                        output = await controller.regrade(args.grading_number, request_id)
                print(json.dumps(output))
            finally:
                await controller.client.close()
    finally:
        cache.close()


if __name__ == "__main__":
    args = arguments()
    try:
        asyncio.run(main(args))
    except (OSError, TypeError, ValueError, RpcLockConflictError) as error:
        raise SystemExit(str(error)) from None
