import argparse
import asyncio
import json
import os
import signal
import sys
from dataclasses import asdict
from datetime import timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4

import httpx
from dex import (
    AsyncClient,
    AsyncWorker,
    BlobCache,
    BlobCacheConfig,
    ClientOptions,
    DexServiceError,
    FlowStatus,
    IdReusePolicy,
    PullWorkerOptions,
    Registry,
    RPCInvokeOptions,
    StartFlowOptions,
    WorkerOptions,
    open_blob_cache,
)

from parking_sync.agreement import (
    STATE,
    AgreementState,
    FailureDecision,
    ParkingSyncAgreement,
    booking_reference,
)
from parking_sync.services import ParkingServices


async def run_worker(registry: Registry, cache: BlobCache, address: str) -> None:
    worker = AsyncWorker(
        registry,
        cache,
        WorkerOptions(
            server_address=address,
            pull=PullWorkerOptions(
                app_worker_id=f"parking-sync-{uuid4()}",
                reserved_rpc_tasks=1,
                stop_drain_timeout=timedelta(seconds=10),
            ),
        ),
    )
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, stop.set)
    worker_task = asyncio.create_task(worker.start())
    ready_task = asyncio.create_task(worker.wait_pull_registered(timeout=30))
    stop_task = asyncio.create_task(stop.wait())
    try:
        await asyncio.wait(
            (worker_task, ready_task, stop_task), return_when=asyncio.FIRST_COMPLETED
        )
        if stop.is_set():
            return
        if worker_task.done():
            await worker_task
            return
        await ready_task
        print(f"Parking sync worker ready (PID {os.getpid()})", flush=True)
        await asyncio.wait((worker_task, stop_task), return_when=asyncio.FIRST_COMPLETED)
    finally:
        try:
            await worker.close()
        finally:
            ready_task.cancel()
            stop_task.cancel()
            await asyncio.gather(ready_task, stop_task, return_exceptions=True)
            for sig in (signal.SIGINT, signal.SIGTERM):
                loop.remove_signal_handler(sig)
            await worker_task


async def get_status(client: AsyncClient, agreement_id: str) -> dict:
    info = await client.describe_flow(agreement_id)
    attributes = await client.get_attributes(agreement_id, STATE, run_id=info.run_id)
    state = attributes[STATE]
    next_due = state.due_at(info.started_at) if info.status is FlowStatus.RUNNING else None
    failures = sorted(state.failures.values(), key=lambda failure: failure.export.number)
    return {
        "agreement_id": agreement_id,
        "run_id": info.run_id,
        "status": info.status.value,
        "total": state.total,
        "scheduled": state.scheduled,
        "done": state.done,
        "booked": state.booked,
        "skipped": state.skipped,
        "in_flight": state.scheduled - state.done - len(failures),
        "next_export_number": state.scheduled + 1 if next_due is not None else None,
        "next_due": next_due.isoformat() if next_due is not None else None,
        "failed_exports": [
            {
                "export_number": failed.export.number,
                "recovery_round": failed.export.recovery_round,
                "reference": booking_reference(agreement_id, failed.export.number),
                "reason": failed.reason,
            }
            for failed in failures
        ],
    }


async def run_command(args: argparse.Namespace) -> int:
    base_url = os.environ.get("DEX_TEST_SERVICES_URL", "")
    if args.command == "worker":
        url = httpx.URL(base_url)
        if url.scheme not in {"http", "https"} or not url.host:
            raise ValueError("Set DEX_TEST_SERVICES_URL to the meter and ledger base URL")

    flow = ParkingSyncAgreement(ParkingServices(base_url))
    registry = Registry([flow], allow_async_handlers=True)
    cache_root = Path(".dex-cache")
    cache_root.mkdir(exist_ok=True)
    with TemporaryDirectory(prefix=f"{args.command}-", dir=cache_root) as cache_dir:
        cache = open_blob_cache(BlobCacheConfig(cache_dir, 64 * 1024 * 1024))
        try:
            if args.command == "worker":
                await run_worker(registry, cache, args.dex_address)
                return 0

            async with AsyncClient(
                registry, cache, ClientOptions(server_address=args.dex_address)
            ) as client:
                return await control(client, flow, args)
        finally:
            cache.close()


async def control(client: AsyncClient, flow: ParkingSyncAgreement, args: argparse.Namespace) -> int:
    agreement_id = args.agreement_id
    if args.command == "start":
        options = StartFlowOptions(
            id_reuse_policy=IdReusePolicy.DISALLOW,
            ignore_already_started=True,
            request_id=args.request_id,
        ).with_attribute(STATE, AgreementState(total=args.exports))
        run_id = await client.start_flow(flow, agreement_id, None, options)
        print(json.dumps({"agreement_id": agreement_id, "run_id": run_id}))
        return 0

    if args.command == "status":
        print(json.dumps(await get_status(client, agreement_id), indent=2))
        return 0

    options = RPCInvokeOptions(request_id=args.request_id)
    if args.command == "run-next":
        result = await client.invoke_rpc(flow.run_next, agreement_id, options=options)
    elif args.command == "skip-next":
        result = await client.invoke_rpc(flow.skip_next, agreement_id, options=options)
    else:
        handler = flow.retry_failed if args.command == "retry-failed" else flow.skip_failed
        decision = FailureDecision(args.export_number, args.recovery_round)
        result = await client.invoke_rpc(handler, agreement_id, decision, options=options)
    print(json.dumps(asdict(result)))
    return 0 if result.accepted else 1


def positive_int(value: str) -> int:
    number = int(value)
    if number < 1:
        raise argparse.ArgumentTypeError("expected a positive integer")
    return number


def nonempty_id(value: str) -> str:
    if not value.strip():
        raise argparse.ArgumentTypeError("expected a non-empty agreement ID")
    return value


def main() -> int:
    parser = argparse.ArgumentParser(description="Run and operate the parking treasury sync")
    parser.add_argument(
        "--dex-address", default=os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")
    )
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("worker", help="serve parking agreement Steps and RPCs")
    descriptions = {
        "start": "start an agreement with a fixed export count",
        "status": "read progress and failed exports",
        "run-next": "run the next scheduled export now",
        "skip-next": "skip the next scheduled export",
        "retry-failed": "retry a specific failed export",
        "skip-failed": "skip a specific failed export",
    }
    for command, description in descriptions.items():
        subparser = commands.add_parser(command, help=description)
        subparser.add_argument("agreement_id", type=nonempty_id)
        if command != "status":
            subparser.add_argument("--request-id", help="reuse for a repeat of the same command")
        if command == "start":
            subparser.add_argument("exports", type=positive_int)
        if command in {"retry-failed", "skip-failed"}:
            subparser.add_argument("export_number", type=positive_int)
            subparser.add_argument(
                "--recovery-round", type=int, help="act only on this failure round"
            )

    args = parser.parse_args()
    if hasattr(args, "request_id") and args.request_id is None:
        args.request_id = str(uuid4())
    try:
        return asyncio.run(run_command(args))
    except (DexServiceError, ValueError, TimeoutError) as exc:
        print(str(exc), file=sys.stderr)
        if getattr(args, "request_id", None):
            print(f"Request ID: {args.request_id}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
