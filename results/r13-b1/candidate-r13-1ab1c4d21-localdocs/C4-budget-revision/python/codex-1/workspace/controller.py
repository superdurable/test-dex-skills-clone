"""Command-line Worker and finance controller for budget revisions."""

import argparse
import asyncio
import json
import math
import os
import re
import signal
import sys
from dataclasses import asdict
from pathlib import Path

import httpx
from dex import (
    AsyncClient,
    AsyncWorker,
    BlobCacheConfig,
    ClientOptions,
    DexServiceError,
    FlowAlreadyStartedError,
    IdReusePolicy,
    PullWorkerOptions,
    Registry,
    StartFlowOptions,
    WorkerOptions,
    open_blob_cache,
)

from budget_round import (
    FLOW_ID,
    MAX_DEPARTMENTS,
    ROUND,
    TASK_QUEUE,
    Adjustment,
    BudgetRevisionRound,
    BudgetServices,
    RoundInput,
)


def load_adjustments(path: Path) -> list[Adjustment]:
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, list) or len(data) > MAX_DEPARTMENTS:
        raise ValueError(f"Expected a JSON list of up to {MAX_DEPARTMENTS} adjustments")

    adjustments = []
    departments = set()
    for index, item in enumerate(data, 1):
        if not isinstance(item, dict) or set(item) != {"department", "amount_usd"}:
            raise ValueError(f"Adjustment {index} must contain department and amount_usd")
        department = item["department"]
        amount = item["amount_usd"]
        if not isinstance(department, str) or not department.strip():
            raise ValueError(f"Adjustment {index} needs a nonempty department")
        if type(amount) not in (int, float) or not math.isfinite(amount):
            raise ValueError(f"Adjustment {index} needs a finite numeric amount_usd")
        if department in departments:
            raise ValueError(f"Duplicate department {department!r}")
        departments.add(department)
        adjustments.append(Adjustment(department, float(amount)))
    return adjustments


def print_json(value: object) -> None:
    print(json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False))


async def run_worker(worker: AsyncWorker) -> None:
    loop = asyncio.get_running_loop()
    stop = asyncio.Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, stop.set)

    worker_task = asyncio.create_task(worker.start())
    ready = asyncio.create_task(worker.wait_pull_registered(timeout=30))
    shutdown = asyncio.create_task(stop.wait())
    try:
        await asyncio.wait((worker_task, ready, shutdown), return_when=asyncio.FIRST_COMPLETED)
        if shutdown.done():
            return
        if worker_task.done():
            await worker_task
            return
        await ready
        print(f"Budget Worker ready (PID {os.getpid()})", flush=True)
        await asyncio.wait((worker_task, shutdown), return_when=asyncio.FIRST_COMPLETED)
    finally:
        ready.cancel()
        shutdown.cancel()
        await asyncio.gather(ready, shutdown, return_exceptions=True)
        await worker.close()
        await worker_task


async def run(args: argparse.Namespace) -> None:
    service_url = ""
    if args.command == "worker":
        service_url = os.environ.get("DEX_TEST_SERVICES_URL", "")
        if not service_url:
            raise ValueError("Set DEX_TEST_SERVICES_URL before starting the Worker")

    async with httpx.AsyncClient(
        base_url=service_url,
        limits=httpx.Limits(max_connections=None),
    ) as http:
        flow = BudgetRevisionRound(BudgetServices(http))
        registry = Registry([flow], allow_async_handlers=True)
        cache_root = Path(os.environ.get("DEX_BLOB_CACHE_DIR", ".local/blob-cache"))
        cache_path = cache_root / args.command
        cache = open_blob_cache(BlobCacheConfig(str(cache_path), 1 << 28))
        try:
            if args.command == "worker":
                worker = AsyncWorker(
                    registry,
                    cache,
                    WorkerOptions(
                        server_address=args.address,
                        pull=PullWorkerOptions(
                            task_queue=TASK_QUEUE,
                            max_concurrent_tasks=args.slots,
                            min_open_slots=3,
                            reserved_rpc_tasks=1,
                        ),
                    ),
                )
                await run_worker(worker)
            else:
                client = AsyncClient(registry, cache, ClientOptions(server_address=args.address))
                try:
                    await run_command(client, flow, args)
                finally:
                    await client.close()
        finally:
            cache.close()


async def run_command(
    client: AsyncClient, flow: BudgetRevisionRound, args: argparse.Namespace
) -> None:
    if args.command == "start":
        if not re.fullmatch(r"[0-9]{4}-Q[1-4]", args.quarter):
            raise ValueError("Specify the quarter as YYYY-Q1, YYYY-Q2, YYYY-Q3, or YYYY-Q4")
        adjustments = load_adjustments(args.adjustments)
        try:
            run_id = await client.start_flow(
                flow,
                FLOW_ID,
                RoundInput(args.quarter, adjustments),
                StartFlowOptions(
                    task_queue=TASK_QUEUE,
                    id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING,
                    request_id=args.quarter,
                    ignore_already_started=True,
                ),
            )
        except FlowAlreadyStartedError as error:
            raise ValueError("A regional budget round is already running") from error
        print_json({"quarter": args.quarter, "flow_id": FLOW_ID, "run_id": run_id})
        return

    if args.run_id:
        state = await client.invoke_rpc(flow.get_round_status, FLOW_ID, run_id=args.run_id)
    else:
        state = (await client.get_attributes(FLOW_ID, ROUND)).get(ROUND)
    if state is None:
        raise ValueError("The revision round is still initializing")
    if args.command == "report" and state.completed_at is None:
        raise ValueError(f"Revision round {state.quarter} is still in progress")
    output = asdict(state)
    output["departments"] = list(output["departments"].values())
    print_json(output)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--address", default=os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801"))
    commands = parser.add_subparsers(dest="command", required=True)
    worker = commands.add_parser("worker", help="Run the Dex Worker")
    worker.add_argument("--slots", type=int, default=MAX_DEPARTMENTS + 2,
                        help="Maximum Worker slots, subject to the Dex Server limit")
    start = commands.add_parser("start", help="Start a quarter's revision round")
    start.add_argument("quarter")
    start.add_argument("adjustments", type=Path, help="JSON file containing the adjustments")
    for name, help_text in (
        ("state", "Read the round's committed department status"),
        ("report", "Read the completed finance report"),
    ):
        command = commands.add_parser(name, help=help_text)
        command.add_argument("run_id", nargs="?", default="", help="Defaults to the latest round")

    args = parser.parse_args()
    try:
        asyncio.run(run(args))
    except (DexServiceError, OSError, OverflowError, ValueError) as error:
        print(f"{error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
