import argparse
import asyncio
import json
import math
import os
import re
import signal
import sys
from dataclasses import asdict
from datetime import timedelta
from pathlib import Path
from tempfile import TemporaryDirectory

import httpx
from dex import (
    AsyncClient,
    AsyncWorker,
    BlobCache,
    BlobCacheConfig,
    ClientOptions,
    DexServiceError,
    FlowAlreadyStartedError,
    FlowStatus,
    IdReusePolicy,
    LongPollTimeoutError,
    PullWorkerOptions,
    Registry,
    StartFlowOptions,
    WorkerOptions,
    open_blob_cache,
)

from .round_flow import (
    MAX_DEPARTMENTS,
    REPORT,
    Adjustment,
    BudgetRevisionRound,
    RoundInput,
    RoundReport,
    initial_report,
)
from .services import BudgetServices

FLOW_ID = "regional-budget-revision"


def read_round(quarter: str, source: str) -> RoundInput:
    if not re.fullmatch(r"[0-9]{4}-Q[1-4]", quarter):
        raise ValueError("Quarter must use YYYY-Q1 through YYYY-Q4")
    values = json.loads(sys.stdin.read() if source == "-" else Path(source).read_text())
    if not isinstance(values, list) or len(values) > MAX_DEPARTMENTS:
        raise ValueError(f"Adjustments must be an array of at most {MAX_DEPARTMENTS} entries")

    departments: set[str] = set()
    adjustments: list[Adjustment] = []
    for index, value in enumerate(values, start=1):
        if not isinstance(value, dict) or set(value) != {"department", "amount_usd"}:
            raise ValueError(f"Adjustment {index} requires department and amount_usd")
        department = value["department"]
        amount = value["amount_usd"]
        if not isinstance(department, str) or not department.strip():
            raise ValueError(f"Adjustment {index} requires a nonempty department")
        if department in departments:
            raise ValueError(f"Duplicate department {department!r}")
        if type(amount) not in (int, float) or not math.isfinite(amount):
            raise ValueError(f"Adjustment {index} requires a finite numeric amount_usd")
        departments.add(department)
        adjustments.append(Adjustment(department, float(amount)))
    return RoundInput(quarter, adjustments)


async def run_worker(
    registry: Registry, cache: BlobCache, address: str, slots: int
) -> None:
    loop = asyncio.get_running_loop()
    stop = asyncio.Event()
    loop.add_signal_handler(signal.SIGTERM, stop.set)
    worker = AsyncWorker(
        registry,
        cache,
        WorkerOptions(
            server_address=address,
            pull=PullWorkerOptions(max_concurrent_tasks=slots, reserved_rpc_tasks=0),
        ),
    )
    running = asyncio.create_task(worker.start())
    stopping = asyncio.create_task(stop.wait())
    try:
        await worker.wait_pull_registered(timeout=30)
        print(f"Budget revision worker ready on {address} (PID {os.getpid()})", flush=True)
        await asyncio.wait((running, stopping), return_when=asyncio.FIRST_COMPLETED)
    finally:
        stopping.cancel()
        await worker.close()
        await running


async def run_command(args: argparse.Namespace) -> int:
    address = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")
    base_url = os.environ.get("DEX_TEST_SERVICES_URL", "")
    if args.command == "worker" and not base_url:
        raise ValueError("Set DEX_TEST_SERVICES_URL before starting the worker")

    cache_root = Path(".dex")
    cache_root.mkdir(exist_ok=True)
    async with httpx.AsyncClient(
        base_url=base_url,
        limits=httpx.Limits(max_connections=None),
        trust_env=False,
    ) as http:
        flow = BudgetRevisionRound(BudgetServices(http))
        registry = Registry([flow], allow_async_handlers=True)
        with TemporaryDirectory(prefix="cache-", dir=cache_root) as directory:
            cache = open_blob_cache(BlobCacheConfig(directory, 64 * 1024 * 1024))
            try:
                if args.command == "worker":
                    await run_worker(registry, cache, address, args.slots)
                    return 0
                async with AsyncClient(registry, cache, ClientOptions(server_address=address)) as client:
                    return await control(client, flow, args)
            finally:
                cache.close()


async def control(
    client: AsyncClient, flow: BudgetRevisionRound, args: argparse.Namespace
) -> int:
    if args.command == "start":
        request = read_round(args.quarter, args.adjustments)
        options = StartFlowOptions(
            id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING,
            ignore_already_started=True,
            request_id=f"budget-round-{request.quarter}",
        ).with_attribute(REPORT, initial_report(request))
        run_id = await client.start_flow(flow, FLOW_ID, request, options)
        print(json.dumps({"quarter": request.quarter, "flow_id": FLOW_ID, "run_id": run_id}))
        return 0

    if args.command == "status":
        attributes = await client.get_attributes(FLOW_ID, REPORT, run_id=args.run_id)
        print(json.dumps(asdict(attributes[REPORT]), ensure_ascii=False, indent=2))
        return 0

    result = await client.wait_for_flow(FLOW_ID, timedelta(seconds=args.wait), run_id=args.run_id)
    if result.status is not FlowStatus.COMPLETED:
        print(f"Round ended with status {result.status.value}: {result.error_message}", file=sys.stderr)
        return 1
    print(json.dumps(asdict(result.single_output(RoundReport)), ensure_ascii=False, indent=2))
    return 0


def positive_integer(value: str) -> int:
    number = int(value)
    if number < 1:
        raise argparse.ArgumentTypeError("Enter a positive integer")
    return number


def main() -> int:
    parser = argparse.ArgumentParser(description="Run and inspect quarterly budget revisions")
    commands = parser.add_subparsers(dest="command", required=True)

    worker = commands.add_parser("worker", help="Run the Dex worker")
    worker.add_argument(
        "--slots", type=positive_integer, default=MAX_DEPARTMENTS + 1,
        help="Maximum concurrent Dex tasks on this worker",
    )

    start = commands.add_parser("start", help="Submit a quarterly revision round")
    start.add_argument("quarter", help="Quarter in YYYY-Qn format")
    start.add_argument("adjustments", help="JSON file containing the adjustments, or - for stdin")

    status = commands.add_parser("status", help="Read the current round state")
    status.add_argument("--run-id", default="", help="Read a specific run instead of the latest")

    report = commands.add_parser("report", help="Wait for and print the completed report")
    report.add_argument("--run-id", default="", help="Read a specific run instead of the latest")
    report.add_argument("--wait", type=positive_integer, default=60, help="Wait time in seconds")

    try:
        return asyncio.run(run_command(parser.parse_args()))
    except FlowAlreadyStartedError:
        print("Another quarterly revision round is active.", file=sys.stderr)
        return 1
    except LongPollTimeoutError:
        print("The round is still running. Run report again to wait for it.", file=sys.stderr)
        return 2
    except (DexServiceError, OSError, ValueError, OverflowError, TimeoutError) as error:
        print(str(error), file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    sys.exit(main())
