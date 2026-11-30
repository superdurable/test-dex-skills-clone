"""Run the worker, start a quarterly round, or read its Dex state."""

import argparse
import asyncio
from dataclasses import asdict
from datetime import timedelta
from hashlib import sha256
import json
import math
import os
from pathlib import Path
import signal
import sys

import httpx
from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, DexServiceError,
    FlowAlreadyStartedError, FlowStatus, IdReusePolicy, LongPollTimeoutError,
    PullWorkerOptions, Registry, StartFlowOptions, WorkerOptions, open_blob_cache,
)

from budget_revision import (
    Adjustment, DepartmentOutcome, MAX_DEPARTMENTS, PLAN, PROGRESS, REPORT,
    RegionalBudgetRevision, RoundPlan, RoundReport, Services, department_key,
)

FLOW_ID = "regional-budget-revision"


def read_plan(round_id: str, path: Path) -> RoundPlan:
    if not round_id.strip():
        raise ValueError("Round ID must be nonempty")
    data = json.loads(path.read_text())
    if not isinstance(data, list) or len(data) > MAX_DEPARTMENTS:
        raise ValueError(f"Provide a JSON array of at most {MAX_DEPARTMENTS} adjustments")

    adjustments = []
    seen = set()
    for row in data:
        if not isinstance(row, dict) or set(row) != {"department", "amount_usd"}:
            raise ValueError("Each adjustment needs department and amount_usd")
        department, amount = row["department"], row["amount_usd"]
        if not isinstance(department, str) or not department.strip() or department in seen:
            raise ValueError("Department names must be nonempty and unique")
        if type(amount) not in (int, float) or not math.isfinite(amount):
            raise ValueError(f"Amount for {department} must be a finite number")
        seen.add(department)
        adjustments.append(Adjustment(department, float(amount)))
    return RoundPlan(round_id, adjustments)


async def start_round(
    client: AsyncClient, flow: RegionalBudgetRevision, round_id: str, path: Path
) -> dict:
    plan = read_plan(round_id, path)
    request = json.dumps(asdict(plan), sort_keys=True, ensure_ascii=True)
    options = StartFlowOptions(
        id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING,
        request_id=sha256(request.encode()).hexdigest(),
        ignore_already_started=True,
    ).with_attribute(PLAN, plan)
    try:
        run_id = await client.start_flow(flow, FLOW_ID, plan, options)
    except FlowAlreadyStartedError as error:
        raise ValueError("Another revision round is already running on the shared sheet") from error
    return {"flow_id": FLOW_ID, "run_id": run_id, "round_id": round_id}


async def read_state(client: AsyncClient, round_id: str) -> dict:
    plan = (await client.get_attributes(FLOW_ID, PLAN)).get(PLAN)
    if plan is None or plan.round_id != round_id:
        raise ValueError(f"Round {round_id!r} is not the current or latest round")
    reads = [PROGRESS.instance(department_key(item.department)) for item in plan.adjustments]
    values = await client.get_attributes(FLOW_ID, PLAN, REPORT, *reads)
    if values.get(PLAN) != plan:
        raise ValueError("The latest round changed during the read")
    if report := values.get(REPORT):
        return {"status": "completed", **asdict(report)}
    rows = [
        values.get(read, DepartmentOutcome(item.department, "pending", "approval"))
        for read, item in zip(reads, plan.adjustments, strict=True)
    ]
    return {"status": "in_progress", **asdict(RoundReport(round_id, rows))}


async def wait_for_report(client: AsyncClient, round_id: str, seconds: float) -> dict:
    async with asyncio.timeout(seconds):
        plan = (await client.get_attributes(FLOW_ID, PLAN)).get(PLAN)
        if plan is None or plan.round_id != round_id:
            raise ValueError(f"Round {round_id!r} is not the current or latest round")
        while True:
            try:
                result = await client.wait_for_flow(FLOW_ID, timedelta(seconds=20))
                break
            except LongPollTimeoutError:
                continue
    if result.status is not FlowStatus.COMPLETED:
        raise ValueError(f"Round ended {result.status.value}: {result.error_message}")
    if len(result.completions) != 1:
        raise ValueError("The completed run did not return one round report")
    report = result.completions[0].decode(RoundReport)
    if report.round_id != round_id:
        raise ValueError("The completed run did not return the requested round's report")
    return asdict(report)


async def run_worker(registry: Registry, cache, address: str) -> None:
    worker = AsyncWorker(
        registry, cache, WorkerOptions(
            server_address=address,
            pull=PullWorkerOptions(
                max_concurrent_tasks=MAX_DEPARTMENTS + 2,
                reserved_rpc_tasks=0,
            ),
        ),
    )
    shutdown = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, shutdown.set)
    worker_task = asyncio.create_task(worker.start())
    ready_task = asyncio.create_task(worker.wait_pull_registered(timeout=30))
    stop_task = asyncio.create_task(shutdown.wait())
    try:
        await asyncio.wait((worker_task, ready_task, stop_task), return_when=asyncio.FIRST_COMPLETED)
        if not stop_task.done():
            if worker_task.done():
                await worker_task
                raise RuntimeError("Worker exited before registering")
            await ready_task
            print(f"Worker ready on {address}", flush=True)
            await asyncio.wait((worker_task, stop_task), return_when=asyncio.FIRST_COMPLETED)
    finally:
        ready_task.cancel()
        stop_task.cancel()
        await asyncio.gather(ready_task, stop_task, return_exceptions=True)
        await worker.close()
        await worker_task


async def run(args: argparse.Namespace) -> None:
    cache = open_blob_cache(BlobCacheConfig(".dex/blob-cache", 1 << 30))
    try:
        if args.command == "worker":
            url = os.environ.get("DEX_TEST_SERVICES_URL")
            if not url:
                raise ValueError("Set DEX_TEST_SERVICES_URL before starting the worker")
            async with httpx.AsyncClient(
                base_url=url, timeout=None, trust_env=False,
                limits=httpx.Limits(max_connections=MAX_DEPARTMENTS + 2),
            ) as http:
                flow = RegionalBudgetRevision(Services(http))
                registry = Registry([flow], allow_async_handlers=True)
                await run_worker(registry, cache, args.address)
            return

        flow = RegionalBudgetRevision(Services(None))
        registry = Registry([flow], allow_async_handlers=True)
        client = AsyncClient(registry, cache, ClientOptions(server_address=args.address))
        try:
            if args.command == "wait":
                result = await wait_for_report(client, args.round_id, args.timeout)
            else:
                async with asyncio.timeout(30):
                    if args.command == "start":
                        result = await start_round(client, flow, args.round_id, args.adjustments)
                    else:
                        result = await read_state(client, args.round_id)
            print(json.dumps(result, indent=2, ensure_ascii=False))
        finally:
            await client.close()
    finally:
        cache.close()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--address", default=os.getenv("DEX_SERVER_ADDRESS", "127.0.0.1:8801"))
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("worker", help="Run the Dex Worker")
    start = commands.add_parser("start", help="Start a round from a JSON file")
    start.add_argument("round_id")
    start.add_argument("adjustments", type=Path)
    status = commands.add_parser("status", help="Read department progress or the completed report")
    status.add_argument("round_id")
    wait = commands.add_parser("wait", help="Wait for and print the completed report")
    wait.add_argument("round_id")
    wait.add_argument("--timeout", type=float, default=60, help="maximum seconds to wait")
    args = parser.parse_args()
    if args.command == "wait" and (not math.isfinite(args.timeout) or args.timeout <= 0):
        parser.error("--timeout must be finite and positive")
    try:
        asyncio.run(run(args))
    except TimeoutError:
        print("Controller deadline elapsed. The round can still be running.", file=sys.stderr)
        return 1
    except (DexServiceError, ValueError, OSError, OverflowError) as error:
        print(error, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
