"""Start a catalog migration, check progress, wait for its result, or run the Worker."""

import argparse
import asyncio
from dataclasses import asdict
from datetime import timedelta
import hashlib
import json
import os
from pathlib import Path
import re
import signal
import sys

import httpx
from dex import (
    AsyncClient,
    AsyncWorker,
    BlobCacheConfig,
    ClientOptions,
    DexServiceError,
    FlowStatus,
    IdReusePolicy,
    LongPollTimeoutError,
    PullWorkerOptions,
    Registry,
    StartFlowOptions,
    WorkerOptions,
    open_blob_cache,
)

from catalog_io import CatalogServices, ExportSpool
from migration import CatalogMigration, EXPORT, MigrationRequest, MigrationResult, WRITTEN


def migration_number(value: str) -> str:
    if not re.fullmatch(r"[A-Za-z0-9_.-]{1,80}", value):
        raise argparse.ArgumentTypeError("Use 1–80 letters, digits, dots, underscores, or hyphens")
    return value


def branch_id(value: str) -> str:
    if not value.strip() or value in {".", ".."}:
        raise argparse.ArgumentTypeError("Provide a valid branch ID")
    return value


def positive_seconds(value: str) -> int:
    seconds = int(value)
    if seconds < 1:
        raise argparse.ArgumentTypeError("Timeout must be positive")
    return seconds


def arguments() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--server", default=os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801"))
    parser.add_argument(
        "--data-dir", type=Path, default=Path(os.environ.get("MIGRATION_DATA_DIR", ".migration"))
    )
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("worker", help="Run the catalog migration Worker")
    start = commands.add_parser("start", help="Start a migration or return its existing run ID")
    start.add_argument("migration_number", type=migration_number)
    start.add_argument("branch_id", type=branch_id)
    status = commands.add_parser("status", help="Read the migration's committed progress")
    status.add_argument("migration_number", type=migration_number)
    wait = commands.add_parser("wait", help="Wait for the final migration result")
    wait.add_argument("migration_number", type=migration_number)
    wait.add_argument("--timeout", type=positive_seconds, default=60)
    return parser.parse_args()


async def serve_worker(worker: AsyncWorker) -> None:
    stopped = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, stopped.set)
    worker_task = asyncio.create_task(worker.start())
    stop_task = asyncio.create_task(stopped.wait())
    try:
        await worker.wait_pull_registered(timeout=30)
        print("Catalog migration worker is ready", flush=True)
        await asyncio.wait((worker_task, stop_task), return_when=asyncio.FIRST_COMPLETED)
    finally:
        stop_task.cancel()
        await worker.close()
        await worker_task
        for sig in (signal.SIGINT, signal.SIGTERM):
            loop.remove_signal_handler(sig)


async def wait_for_result(client: AsyncClient, flow_id: str, seconds: int) -> tuple[dict, int]:
    clock = asyncio.get_running_loop().time
    deadline = clock() + seconds
    remaining = deadline - clock()
    while remaining > 0:
        try:
            result = await client.wait_for_flow(flow_id, timedelta(seconds=min(remaining, 30)))
        except LongPollTimeoutError:
            remaining = deadline - clock()
            continue
        if result.status is FlowStatus.COMPLETED:
            return {"status": result.status.value, **asdict(result.single_output(MigrationResult))}, 0
        return {"status": result.status.value, "error": result.error_message}, 1
    return {"status": "wait_timeout"}, 2


async def run_command(args: argparse.Namespace) -> int:
    services_url = os.environ.get("DEX_TEST_SERVICES_URL", "")
    if args.command == "worker" and not services_url:
        raise ValueError("Set DEX_TEST_SERVICES_URL before starting the Worker")

    args.data_dir.mkdir(parents=True, exist_ok=True)
    spool = ExportSpool(args.data_dir / "export.sqlite3")
    async with httpx.AsyncClient(base_url=services_url, trust_env=False) as http:
        flow = CatalogMigration(CatalogServices(http), spool)
        registry = Registry([flow], allow_async_handlers=True)
        cache = open_blob_cache(BlobCacheConfig(str(args.data_dir / "blob-cache"), 32 << 20))
        try:
            if args.command == "worker":
                spool.initialize()
                worker = AsyncWorker(
                    registry,
                    cache,
                    WorkerOptions(
                        server_address=args.server,
                        pull=PullWorkerOptions(max_concurrent_tasks=8),
                    ),
                )
                await serve_worker(worker)
                return 0

            client = AsyncClient(registry, cache, ClientOptions(server_address=args.server))
            try:
                return await control(client, flow, args)
            finally:
                await client.close()
        finally:
            cache.close()


async def control(client: AsyncClient, flow: CatalogMigration, args: argparse.Namespace) -> int:
    flow_id = f"catalog-migration-{args.migration_number}"
    details = {"migration_number": args.migration_number, "flow_id": flow_id}
    exit_code = 0
    if args.command == "start":
        request = MigrationRequest(args.migration_number, args.branch_id)
        branch_key = hashlib.sha256(args.branch_id.encode()).hexdigest()
        details["run_id"] = await client.start_flow(
            flow,
            flow_id,
            request,
            StartFlowOptions(
                request_id=f"{flow_id}-{branch_key}",
                ignore_already_started=True,
                id_reuse_policy=IdReusePolicy.DISALLOW,
            ),
        )
        details["branch_id"] = args.branch_id
    elif args.command == "status":
        info = await client.describe_flow(flow_id)
        attrs = await client.get_attributes(flow_id, EXPORT, WRITTEN)
        export = attrs.get(EXPORT)
        details.update(
            run_id=info.run_id,
            status=info.status.value,
            records_read=export.records_read if export else 0,
            records_written=attrs.get(WRITTEN, 0),
            export_finished=export.finished if export else False,
        )
    else:
        result, exit_code = await wait_for_result(client, flow_id, args.timeout)
        details.update(result)

    print(json.dumps(details))
    return exit_code


def main() -> int:
    try:
        return asyncio.run(run_command(arguments()))
    except (DexServiceError, OSError, ValueError) as error:
        print(str(error), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
