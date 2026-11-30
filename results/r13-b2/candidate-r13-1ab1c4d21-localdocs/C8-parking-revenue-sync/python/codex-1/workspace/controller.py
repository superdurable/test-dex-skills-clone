"""Command-line controller and worker entry point for the parking sync."""
import argparse
import asyncio
import json
import os
import signal
import sys
from dataclasses import asdict
from datetime import timedelta
from uuid import uuid4

import httpx
from dex import (
    AsyncClient,
    AsyncWorker,
    BlobCacheConfig,
    ClientOptions,
    DexServiceError,
    IdReusePolicy,
    PullWorkerOptions,
    Registry,
    RPCInvokeOptions,
    RpcLockConflictError,
    StartFlowOptions,
    StepExecutionId,
    WaitForStepCompletionOptions,
    WorkerOptions,
    open_blob_cache,
)

from parking_sync import (
    STATE,
    Agreement,
    FailureAction,
    ParkingSync,
    ScheduleAction,
    agreement_flow_id,
)


def positive_integer(value: str) -> int:
    number = int(value)
    if number < 1:
        raise argparse.ArgumentTypeError("must be a positive integer")
    return number


def parser() -> argparse.ArgumentParser:
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--dex-address", default=os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801"))
    commands = cli.add_subparsers(dest="command", required=True)
    commands.add_parser("worker", help="run the Dex worker in the foreground")

    start = commands.add_parser("start", help="start an agreement")
    start.add_argument("agreement_id")
    start.add_argument("export_count", type=positive_integer)

    status = commands.add_parser("status", help="show progress and outstanding failures")
    status.add_argument("agreement_id")

    for name in ("run-next", "skip-next", "retry-failed", "skip-failed"):
        action = commands.add_parser(name)
        action.add_argument("agreement_id")
        action.add_argument("export_number", type=positive_integer)
        if name.endswith("-failed"):
            action.add_argument("batch", type=positive_integer)
        action.add_argument("--request-id", help="reuse this ID when resending the same action")
    return cli


async def run_worker(address: str) -> None:
    url = os.environ.get("DEX_TEST_SERVICES_URL")
    if not url:
        raise ValueError("Set DEX_TEST_SERVICES_URL to the provided services base URL.")

    async with httpx.AsyncClient(base_url=url, headers={"Accept": "application/json"}) as services:
        flow = ParkingSync(services)
        registry = Registry([flow], allow_async_handlers=True)
        cache = open_blob_cache(BlobCacheConfig(".dex-cache/worker", 1 << 26))
        worker = AsyncWorker(
            registry,
            cache,
            WorkerOptions(
                server_address=address,
                pull=PullWorkerOptions(max_concurrent_tasks=32, reserved_rpc_tasks=4),
            ),
        )
        loop = asyncio.get_running_loop()
        stopping = asyncio.Event()
        loop.add_signal_handler(signal.SIGTERM, stopping.set)
        stop_task = asyncio.create_task(stopping.wait())
        worker_task = asyncio.create_task(worker.start())
        try:
            await worker.wait_pull_registered(timeout=30)
            print(f"Parking sync worker ready (PID {os.getpid()})", flush=True)
            await asyncio.wait((worker_task, stop_task), return_when=asyncio.FIRST_COMPLETED)
        finally:
            stop_task.cancel()
            try:
                await worker.close()
                await worker_task
            finally:
                loop.remove_signal_handler(signal.SIGTERM)
                cache.close()


async def invoke_action(client: AsyncClient, method, flow_id: str, action, request_id: str):
    options = RPCInvokeOptions(request_id=request_id)
    for delay in (0.02, 0.05, 0.1, 0.2, 0.4):
        try:
            return await client.invoke_rpc(method, flow_id, action, options=options)
        except RpcLockConflictError:
            await asyncio.sleep(delay)
    return await client.invoke_rpc(method, flow_id, action, options=options)


async def read_status(client: AsyncClient, flow_id: str) -> dict:
    info = await client.describe_flow(flow_id)
    state = (await client.get_attributes(flow_id, STATE)).get(STATE)
    result = {"flow_id": info.flow_id, "run_id": info.run_id, "status": info.status.name}
    if state is None:
        return result
    result.update(
        agreement_id=state.agreement.agreement_id,
        export_count=state.agreement.export_count,
        started_at=state.started_at.isoformat(),
        done=state.done,
        booked=state.booked,
        skipped=state.skipped,
        dispatched=state.dispatched,
        in_flight=state.dispatched - state.done - len(state.failed),
        next_export_number=state.dispatched + 1 if state.next_due_at else None,
        next_due_at=state.next_due_at.isoformat() if state.next_due_at else None,
        next_action=state.next_action.action if state.next_action else None,
        failed=[
            {
                "export_number": item.export.number,
                "batch": item.export.batch,
                "reason": item.reason,
                "reference": item.export.reference,
            }
            for item in sorted(state.failed.values(), key=lambda failure: failure.export.number)
        ],
    )
    return result


async def control(args: argparse.Namespace) -> int:
    if args.command == "worker":
        await run_worker(args.dex_address)
        return 0

    if not args.agreement_id.strip():
        raise ValueError("An agreement ID is required.")
    flow_id = agreement_flow_id(args.agreement_id)
    flow = ParkingSync()
    registry = Registry([flow], allow_async_handlers=True)
    cache = open_blob_cache(BlobCacheConfig(".dex-cache/controller", 1 << 26))
    client = AsyncClient(registry, cache, ClientOptions(server_address=args.dex_address))
    try:
        if args.command == "start":
            run_id = await client.start_flow(
                flow,
                flow_id,
                Agreement(args.agreement_id, args.export_count),
                StartFlowOptions(
                    id_reuse_policy=IdReusePolicy.DISALLOW,
                    ignore_already_started=True,
                    request_id=f"start-{args.export_count}",
                ),
            )
            print(json.dumps({"flow_id": flow_id, "run_id": run_id}), flush=True)
            await client.wait_for_step_completion(
                flow_id,
                StepExecutionId("StartAgreement"),
                WaitForStepCompletionOptions(request_timeout=timedelta(seconds=30)),
            )
            return 0
        if args.command == "status":
            print(json.dumps(await read_status(client, flow_id), indent=2))
            return 0

        verb = args.command.split("-", 1)[0]
        if args.command.endswith("-next"):
            method = flow.act_on_next
            action = ScheduleAction(args.export_number, verb)
        else:
            method = flow.resolve_failed
            action = FailureAction(args.export_number, args.batch, verb)
        request_id = args.request_id or uuid4().hex
        try:
            result = await invoke_action(client, method, flow_id, action, request_id)
        except DexServiceError:
            print(f"Action request ID {request_id}", file=sys.stderr)
            raise
        print(json.dumps({**asdict(result), "request_id": request_id}))
        return 0 if result.accepted else 1
    finally:
        await client.close()
        cache.close()


def main() -> None:
    try:
        status = asyncio.run(control(parser().parse_args()))
    except (DexServiceError, OSError, TimeoutError, ValueError) as error:
        print(str(error), file=sys.stderr)
        status = 1
    except KeyboardInterrupt:
        status = 130
    raise SystemExit(status)


if __name__ == "__main__":
    main()
