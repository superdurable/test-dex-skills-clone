import argparse
import asyncio
import hashlib
import json
import os
import signal
import sys
from dataclasses import asdict
from datetime import timedelta
from pathlib import Path
from urllib.parse import urlsplit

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

from .catalog import CatalogServices, PageSpool
from .flow import (
    EXPORT,
    MIGRATION,
    WRITTEN,
    CatalogMigration,
    ExportProgress,
    MigrationRequest,
    MigrationResult,
)


def flow_id_for(migration_number: str) -> str:
    return f"catalog-migration-{migration_number}"


async def start_migration(
    client: AsyncClient, flow: CatalogMigration, request: MigrationRequest
) -> dict:
    flow_id = flow_id_for(request.migration_number)
    branch_key = hashlib.sha256(request.branch_id.encode()).hexdigest()
    options = StartFlowOptions(
        id_reuse_policy=IdReusePolicy.DISALLOW,
        request_id=f"start-{branch_key}",
        ignore_already_started=True,
    ).with_attribute(MIGRATION, request)
    run_id = await client.start_flow(flow, flow_id, request, options)
    return {**asdict(request), "flow_id": flow_id, "run_id": run_id}


async def migration_status(client: AsyncClient, flow_id: str) -> dict:
    info = await client.describe_flow(flow_id)
    values = await client.get_attributes(flow_id, MIGRATION, EXPORT, WRITTEN, run_id=info.run_id)
    progress = values.get(EXPORT, ExportProgress())
    return {
        **asdict(values[MIGRATION]),
        "flow_id": flow_id,
        "run_id": info.run_id,
        "status": info.status.value,
        "export_done": progress.export_done,
        "records_read": progress.records_read,
        "records_written": values.get(WRITTEN, 0),
    }


async def run_worker(registry: Registry, cache, address: str, spool: PageSpool) -> None:
    await asyncio.to_thread(spool.initialize)
    options = WorkerOptions(
        server_address=address,
        pull=PullWorkerOptions(max_concurrent_tasks=8),
    )
    worker = AsyncWorker(registry, cache, options)
    loop = asyncio.get_running_loop()
    stopping = asyncio.Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, stopping.set)
    worker_task = asyncio.create_task(worker.start())
    stop_task = asyncio.create_task(stopping.wait())
    try:
        await worker.wait_pull_registered(timeout=30)
        print(f"Worker ready at {address}", flush=True)
        await asyncio.wait((worker_task, stop_task), return_when=asyncio.FIRST_COMPLETED)
    finally:
        stop_task.cancel()
        for sig in (signal.SIGINT, signal.SIGTERM):
            loop.remove_signal_handler(sig)
        await worker.close()
        await worker_task


async def run(args: argparse.Namespace) -> int:
    base_url = os.environ.get("DEX_TEST_SERVICES_URL", "")
    if args.command == "worker":
        parsed = urlsplit(base_url)
        if parsed.scheme not in {"http", "https"} or not parsed.netloc:
            raise ValueError("DEX_TEST_SERVICES_URL must be an HTTP or HTTPS base URL")
    spool = PageSpool(args.state_dir / "export-pages.sqlite3")
    cache_path = args.state_dir / ("worker-cache" if args.command == "worker" else "client-cache")
    cache = open_blob_cache(BlobCacheConfig(str(cache_path), 1 << 28))
    try:
        async with httpx.AsyncClient(base_url=base_url) as http:
            flow = CatalogMigration(CatalogServices(http), spool)
            registry = Registry([flow], allow_async_handlers=True)
            if args.command == "worker":
                await run_worker(registry, cache, args.dex_address, spool)
                return 0

            options = ClientOptions(server_address=args.dex_address)
            async with AsyncClient(registry, cache, options) as client:
                if args.command == "start":
                    async with asyncio.timeout(30):
                        started = await start_migration(
                            client, flow, MigrationRequest(args.migration_number, args.branch_id)
                        )
                    print(json.dumps(started))
                    return 0

                flow_id = flow_id_for(args.migration_number)
                if args.command == "status":
                    async with asyncio.timeout(30):
                        status = await migration_status(client, flow_id)
                    print(json.dumps(status))
                    return 0

                async with asyncio.timeout(args.timeout + 5):
                    result = await client.wait_for_flow(flow_id, timedelta(seconds=args.timeout))
                if result.status is FlowStatus.COMPLETED:
                    output = result.single_output(MigrationResult)
                    print(json.dumps({"status": result.status.value, **asdict(output)}))
                    return 0
                async with asyncio.timeout(30):
                    status = await migration_status(client, flow_id)
                print(json.dumps({**status, "error": result.error_message}))
                return 1
    finally:
        cache.close()


def nonempty(value: str) -> str:
    if not value.strip():
        raise argparse.ArgumentTypeError("must be nonempty")
    return value


def positive_seconds(value: str) -> int:
    seconds = int(value)
    if seconds < 1:
        raise argparse.ArgumentTypeError("must be a positive number of seconds")
    return seconds


def main() -> int:
    parser = argparse.ArgumentParser(description="Migrate a branch catalog with Dex")
    parser.add_argument("--dex-address", default=os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801"))
    parser.add_argument(
        "--state-dir", type=Path,
        default=Path(os.environ.get("CATALOG_MIGRATION_STATE_DIR", ".catalog-migration")),
    )
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("worker", help="Run the Dex worker")
    start = commands.add_parser("start", help="Start a branch migration")
    start.add_argument("migration_number", type=nonempty)
    start.add_argument("branch_id", type=nonempty)
    status = commands.add_parser("status", help="Read current migration counts")
    status.add_argument("migration_number", type=nonempty)
    wait = commands.add_parser("wait", help="Wait for the final migration result")
    wait.add_argument("migration_number", type=nonempty)
    wait.add_argument("--timeout", type=positive_seconds, default=30, metavar="SECONDS")
    args = parser.parse_args()
    try:
        return asyncio.run(run(args))
    except (LongPollTimeoutError, TimeoutError):
        print("The request timed out.", file=sys.stderr)
        return 2
    except (DexServiceError, ValueError) as error:
        print(str(error), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
