"""Run the Worker or control a parking treasury agreement through Dex."""

import argparse
import asyncio
import json
import os
import signal
import sys
from dataclasses import asdict
from datetime import datetime
from tempfile import TemporaryDirectory
from uuid import uuid4

from dex import (
    AsyncClient,
    AsyncWorker,
    BlobCache,
    BlobCacheConfig,
    ClientOptions,
    DexServiceError,
    PullWorkerOptions,
    Registry,
    RPCInvokeOptions,
    RpcLockConflictError,
    StartFlowOptions,
    WorkerOptions,
    open_blob_cache,
)

from parking_treasury import STATE, FailureDecision, ParkingTreasuryAgreement, StartAgreement


ACTIONS = {
    "run-next": "run",
    "skip-next": "skip",
    "retry-failed": "retry",
    "skip-failed": "skip",
}


def positive_integer(value: str) -> int:
    number = int(value)
    if number < 1:
        raise argparse.ArgumentTypeError("must be a positive integer")
    return number


def arguments() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--server", default=os.getenv("DEX_SERVER_ADDRESS", "127.0.0.1:8801"))
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("worker", help="serve the agreement's Steps and RPCs")
    start = commands.add_parser("start", help="start an agreement")
    start.add_argument("agreement_id")
    start.add_argument("total_exports", type=positive_integer)
    commands.add_parser("status", help="read agreement status").add_argument("agreement_id")
    for command in ACTIONS:
        action = commands.add_parser(command)
        action.add_argument("agreement_id")
        if command.endswith("-failed"):
            action.add_argument("export_number", type=positive_integer)
        action.add_argument("--request-id", help="reuse for a retry of the same command")
    args = parser.parse_args()
    if args.command in ACTIONS and args.request_id is None:
        args.request_id = uuid4().hex
    return args


async def serve_worker(registry: Registry, cache: BlobCache, address: str) -> None:
    worker = AsyncWorker(
        registry,
        cache,
        WorkerOptions(
            server_address=address,
            pull=PullWorkerOptions(max_concurrent_tasks=16, reserved_rpc_tasks=2),
        ),
    )
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for signum in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(signum, stop.set)
    task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=15)
        print(f"Parking treasury Worker ready (PID {os.getpid()})", flush=True)
        stopped = asyncio.create_task(stop.wait())
        try:
            await asyncio.wait((task, stopped), return_when=asyncio.FIRST_COMPLETED)
        finally:
            stopped.cancel()
    finally:
        await worker.close()
        await task


async def get_status(client: AsyncClient, agreement_id: str) -> dict:
    info = await client.describe_flow(agreement_id)
    state = (await client.get_attributes(agreement_id, STATE)).get(STATE)
    view = {
        "agreement_id": agreement_id,
        "run_id": info.run_id,
        "status": info.status.value,
        "started_at": info.started_at,
    }
    if state is not None:
        view.update(
            total_exports=state.total_exports,
            issued=state.issued,
            done=state.done,
            booked=state.booked,
            skipped=state.skipped,
            in_flight=state.issued - state.done - len(state.failures),
            next_export_at=state.next_export_at,
            failed_exports=[
                {
                    "export_number": failure.export.number,
                    "amount_cents": failure.export.amount_cents,
                    "reference": failure.reference,
                    "reason": failure.reason,
                    "stage": failure.stage,
                }
                for failure in sorted(state.failures.values(), key=lambda entry: entry.export.number)
            ],
        )
    return view


async def run_command(client: AsyncClient, flow: ParkingTreasuryAgreement,
                      args: argparse.Namespace) -> tuple[dict, int]:
    if args.command == "start":
        run_id = await client.start_flow(
            flow, args.agreement_id, StartAgreement(args.total_exports),
            StartFlowOptions(
                request_id=f"start-{args.total_exports}", ignore_already_started=True,
            ),
        )
        # Allow an immediate operator action as soon as start returns.
        async with asyncio.timeout(15):
            while (await client.get_attributes(args.agreement_id, STATE)).get(STATE) is None:
                await asyncio.sleep(0.1)
        return {"agreement_id": args.agreement_id, "run_id": run_id}, 0

    if args.command == "status":
        return await get_status(client, args.agreement_id), 0

    action = ACTIONS[args.command]
    if args.command.endswith("-failed"):
        method, payload = flow.resolve_failed_export, FailureDecision(args.export_number, action)
    else:
        method, payload = flow.override_next_export, action
    options = RPCInvokeOptions(request_id=args.request_id)
    for delay in (0, 0.05, 0.1, 0.2, 0.4, 0.8, 1.6):
        await asyncio.sleep(delay)
        try:
            result = await client.invoke_rpc(method, args.agreement_id, payload, options=options)
        except RpcLockConflictError:
            if delay == 1.6:
                raise
        else:
            return {**asdict(result), "request_id": options.request_id}, 0 if result.accepted else 2
    raise AssertionError("RPC retry loop ended without a result")


def encode_datetime(value: datetime) -> str:
    return value.isoformat()


async def main(args: argparse.Namespace) -> int:
    base_url = os.getenv("DEX_TEST_SERVICES_URL", "")
    if args.command == "worker" and not base_url:
        raise ValueError("Set DEX_TEST_SERVICES_URL before starting the Worker")
    flow = ParkingTreasuryAgreement(base_url)
    registry = Registry([flow], allow_async_handlers=True)
    os.makedirs(".dex", exist_ok=True)
    with TemporaryDirectory(prefix="cache-", dir=".dex") as cache_dir:
        cache = open_blob_cache(BlobCacheConfig(cache_dir, 32 << 20))
        try:
            if args.command == "worker":
                await serve_worker(registry, cache, args.server)
                return 0
            client = AsyncClient(registry, cache, ClientOptions(server_address=args.server))
            try:
                async with asyncio.timeout(30):
                    output, status = await run_command(client, flow, args)
            finally:
                await client.close()
            print(json.dumps(output, indent=2, default=encode_datetime))
            return status
        finally:
            cache.close()


if __name__ == "__main__":
    args = arguments()
    try:
        sys.exit(asyncio.run(main(args)))
    except (DexServiceError, TimeoutError, ValueError) as error:
        print(f"{type(error).__name__}: {error}", file=sys.stderr)
        if args.command in ACTIONS:
            print(f"Request ID {args.request_id}", file=sys.stderr)
        sys.exit(1)
