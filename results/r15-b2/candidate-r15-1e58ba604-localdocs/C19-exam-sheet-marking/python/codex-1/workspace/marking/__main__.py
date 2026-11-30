from dataclasses import asdict
from datetime import timedelta
from pathlib import Path
from uuid import uuid4
import argparse
import asyncio
import json
import os
import signal
from tempfile import TemporaryDirectory

import httpx
from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, DexServiceError,
    PullWorkerOptions, Registry, RpcLockConflictError, WorkerOptions, open_blob_cache,
)

from .controller import Controller
from .grading import CALL_TIMEOUT, Sheet, SheetGrading
from .session import MarkingSession


MESSAGES = {
    "full": "The waiting list is full. Send the sheet again later.",
    "closed": "The marking session has ended.",
    "not_found": "No record was found for that number.",
    "grading_busy": "This sheet already has a pending grading attempt. Try again later.",
    "sheet_conflict": "This sheet ID already belongs to a different candidate.",
    "session_exists": "This session number was already used with another initial batch.",
    "session_unavailable": "The session did not finish normally. Regrade is unavailable.",
    "busy": "The session is busy. Send the request again later.",
}


async def serve_worker(registry, cache, address: str) -> None:
    worker = AsyncWorker(
        registry,
        cache,
        WorkerOptions(
            server_address=address,
            pull=PullWorkerOptions(
                max_concurrent_tasks=64,
                reserved_rpc_tasks=8,
                stop_drain_timeout=timedelta(seconds=5),
            ),
        ),
    )
    stopping = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, stopping.set)
    running = asyncio.create_task(worker.start())
    stop_task = asyncio.create_task(stopping.wait())
    try:
        await worker.wait_pull_registered(timeout=30)
        print(f"Worker ready at {address}", flush=True)
        await asyncio.wait((running, stop_task), return_when=asyncio.FIRST_COMPLETED)
    finally:
        stop_task.cancel()
        await worker.close()
        await running


async def run(args: argparse.Namespace) -> dict | None:
    worker_mode = args.command == "worker"
    service_url = os.environ.get("DEX_TEST_SERVICES_URL")
    if worker_mode and not service_url:
        raise ValueError("Set DEX_TEST_SERVICES_URL before starting the worker.")

    async with httpx.AsyncClient(
        base_url=service_url or "",
        timeout=httpx.Timeout(CALL_TIMEOUT.total_seconds(), connect=15),
    ) as scoring:
        grading = SheetGrading(scoring if worker_mode else None)
        session = MarkingSession(grading, lambda: client)
        registry = Registry([session, grading], allow_async_handlers=True)
        cache_root = Path(args.cache_dir)
        cache_root.mkdir(parents=True, exist_ok=True)
        with TemporaryDirectory(dir=cache_root, prefix="marking-") as cache_dir:
            cache = open_blob_cache(BlobCacheConfig(cache_dir, 128 * 1024 * 1024))
            client = AsyncClient(registry, cache, ClientOptions(server_address=args.dex_address))
            controller = Controller(client, session)
            try:
                if worker_mode:
                    await serve_worker(registry, cache, args.dex_address)
                    return None
                return await command(args, controller)
            finally:
                await client.close()
                cache.close()


async def command(args: argparse.Namespace, controller: Controller) -> dict:
    if args.command == "start":
        raw = json.loads(Path(args.batch).read_text())
        if not isinstance(raw, list) or any(
            not isinstance(item, dict) or set(item) != {"sheet_id", "candidate_number"}
            for item in raw
        ):
            raise ValueError("A batch file must be a JSON array of sheet_id/candidate_number objects.")
        return await controller.start(args.session_number, [Sheet(**item) for item in raw])
    if args.command == "submit":
        return asdict(await controller.submit(
            args.session_number, Sheet(args.sheet_id, args.candidate_number)
        ))
    if args.command == "session":
        return await controller.counts(args.session_number)
    if args.command == "grading":
        return await controller.grading(args.grading_number)
    return asdict(await controller.regrade(args.grading_number, args.request_id))


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Dex exam marking controller")
    parser.add_argument("--dex-address", default=os.environ.get("DEX_ADDRESS", "127.0.0.1:8801"))
    parser.add_argument("--cache-dir", default=".dex-local/cache")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("worker", help="run the Dex worker")
    start = commands.add_parser("start", help="start a session with a JSON batch")
    start.add_argument("session_number")
    start.add_argument("batch")
    submit = commands.add_parser("submit", help="send one scanned sheet")
    submit.add_argument("session_number")
    submit.add_argument("sheet_id")
    submit.add_argument("candidate_number")
    commands.add_parser("session", help="read marking session counts").add_argument("session_number")
    commands.add_parser("grading", help="look up a grading job").add_argument("grading_number")
    regrade = commands.add_parser("regrade", help="request a new attempt for a grading number")
    regrade.add_argument("grading_number")
    regrade.add_argument("--request-id")
    args = parser.parse_args()
    if args.command == "regrade" and args.request_id is None:
        args.request_id = uuid4().hex
    return args


def main() -> int:
    args = parse_args()
    try:
        result = asyncio.run(run(args))
    except RpcLockConflictError:
        result = {"status": "busy"}
    except (OSError, ValueError, DexServiceError) as error:
        result = {"status": "error", "message": str(error)}
    if result is None:
        return 0
    if args.command == "regrade":
        result["request_id"] = args.request_id
    status = result["status"]
    rejected = status in MESSAGES and not (args.command == "session" and status == "closed")
    if rejected:
        result.setdefault("message", MESSAGES[status])
    print(json.dumps(result))
    return int(rejected or status == "error")


if __name__ == "__main__":
    raise SystemExit(main())
