"""Run a migration worker or start, inspect, and wait for a migration."""

import argparse
import asyncio
import hashlib
import json
import logging
import os
import signal
import sys
from dataclasses import asdict
from datetime import timedelta
from pathlib import Path

import httpx
from dex import (
    AsyncClient,
    AsyncWorker,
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

from catalog_migration import (
    EXPORT_COMPLETE,
    MIGRATION,
    RECORDS_READ,
    RECORDS_WRITTEN,
    CatalogMigration,
    MigrationRequest,
    MigrationTotals,
)
from catalog_services import CatalogServices, PageSpool

logger = logging.getLogger(__name__)


def migration_flow_id(migration_number: str) -> str:
    digest = hashlib.sha256(migration_number.encode()).hexdigest()
    return f"catalog-migration-{digest}"


async def start_migration(
    client: AsyncClient, flow: CatalogMigration, request: MigrationRequest
) -> dict[str, str]:
    flow_id = migration_flow_id(request.migration_number)
    # Dex compares just the request ID on a repeated start. A different branch
    # must use a different request ID so it cannot silently reuse this migration.
    request_id = hashlib.sha256(request.branch_id.encode()).hexdigest()
    options = StartFlowOptions(
        request_id=request_id,
        ignore_already_started=True,
        id_reuse_policy=IdReusePolicy.DISALLOW,
    ).with_attribute(MIGRATION, request)
    run_id = await client.start_flow(flow, flow_id, request, options)
    return {**asdict(request), "flow_id": flow_id, "run_id": run_id}


async def migration_state(client: AsyncClient, migration_number: str) -> dict[str, object]:
    flow_id = migration_flow_id(migration_number)
    info = await client.describe_flow(flow_id)
    values = await client.get_attributes(
        flow_id, MIGRATION, RECORDS_READ, RECORDS_WRITTEN, EXPORT_COMPLETE
    )
    request = values[MIGRATION]
    return {
        **asdict(request),
        "flow_id": info.flow_id,
        "run_id": info.run_id,
        "status": info.status.value,
        "records_read": values.get(RECORDS_READ, 0),
        "records_written": values.get(RECORDS_WRITTEN, 0),
        "export_complete": values.get(EXPORT_COMPLETE, False),
    }


async def wait_for_migration(
    client: AsyncClient, migration_number: str
) -> tuple[dict[str, object], int]:
    flow_id = migration_flow_id(migration_number)
    while True:
        try:
            result = await client.wait_for_flow(flow_id, timeout=timedelta(seconds=20))
            break
        except LongPollTimeoutError:
            continue
    state = await migration_state(client, migration_number)
    if result.status is FlowStatus.COMPLETED:
        return {**state, **asdict(result.single_output(MigrationTotals))}, 0
    return {**state, "error": result.error_message}, 1


async def run_worker(worker: AsyncWorker) -> None:
    shutdown = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, shutdown.set)

    worker_task = asyncio.create_task(worker.start())
    shutdown_task = asyncio.create_task(shutdown.wait())
    ready_task = asyncio.create_task(worker.wait_pull_registered(timeout=30))
    try:
        done, _ = await asyncio.wait(
            (worker_task, shutdown_task, ready_task), return_when=asyncio.FIRST_COMPLETED
        )
        if ready_task in done:
            await ready_task
            logger.info("Catalog migration worker ready (PID %s)", os.getpid())
            await asyncio.wait((worker_task, shutdown_task), return_when=asyncio.FIRST_COMPLETED)
    finally:
        ready_task.cancel()
        shutdown_task.cancel()
        await asyncio.gather(ready_task, shutdown_task, return_exceptions=True)
        await worker.close()
        await worker_task
        for sig in (signal.SIGINT, signal.SIGTERM):
            loop.remove_signal_handler(sig)


async def run(args: argparse.Namespace) -> int:
    spool = PageSpool(args.state_dir / "export.sqlite3")
    base_url = os.environ.get("DEX_TEST_SERVICES_URL", "")
    if args.command == "worker":
        url = httpx.URL(base_url)
        if url.scheme not in ("http", "https") or not url.host:
            raise ValueError("Set DEX_TEST_SERVICES_URL to the provided services' base URL")
        spool.initialize()

    async with httpx.AsyncClient(base_url=base_url) as http:
        flow = CatalogMigration(CatalogServices(http), spool)
        registry = Registry([flow], allow_async_handlers=True)
        cache = open_blob_cache(BlobCacheConfig(str(args.state_dir / "dex-cache"), 64 << 20))
        try:
            if args.command == "worker":
                worker = AsyncWorker(
                    registry,
                    cache,
                    WorkerOptions(
                        server_address=args.server,
                        pull=PullWorkerOptions(max_concurrent_tasks=8),
                    ),
                )
                await run_worker(worker)
                return 0

            client = AsyncClient(registry, cache, ClientOptions(server_address=args.server))
            try:
                if args.command == "start":
                    request = MigrationRequest(args.migration_number, args.branch_id)
                    output = await start_migration(client, flow, request)
                elif args.command == "status":
                    output = await migration_state(client, args.migration_number)
                else:
                    output, exit_code = await wait_for_migration(client, args.migration_number)
                    print(json.dumps(output))
                    return exit_code
                print(json.dumps(output))
                return 0
            finally:
                await client.close()
        finally:
            cache.close()


def nonempty(value: str) -> str:
    if not value.strip():
        raise argparse.ArgumentTypeError("must be nonempty")
    return value


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--server", default=os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801"))
    parser.add_argument(
        "--state-dir",
        type=Path,
        default=Path(os.environ.get("CATALOG_STATE_DIR", ".catalog-state")),
    )
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("worker", help="run the Dex worker")
    start = commands.add_parser("start", help="start a branch migration")
    start.add_argument("migration_number", type=nonempty)
    start.add_argument("branch_id", type=nonempty)
    for command in ("status", "wait"):
        commands.add_parser(command).add_argument("migration_number", type=nonempty)

    args = parser.parse_args()
    logging.basicConfig(level=logging.WARNING)
    logger.setLevel(logging.INFO)
    try:
        return asyncio.run(run(args))
    except FlowAlreadyStartedError:
        print("That migration number already belongs to another start request.", file=sys.stderr)
    except (DexServiceError, ValueError, TimeoutError) as error:
        print(error, file=sys.stderr)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
