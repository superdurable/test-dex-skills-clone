"""Minimal controller: starts a migration, triggers every user action, reads state.

Run against a local Dex (`dexcli dev`):
    python -m catalog_migration.controller --server 127.0.0.1:8801 --migration 1 --branch central
"""

import argparse
import asyncio
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, FlowStatus, IdReusePolicy,
    LongPollTimeoutError, PullWorkerOptions, Registry, StartFlowOptions, WorkerOptions,
    open_blob_cache,
)

from .migration_flow import (
    RECORDS_READ, RECORDS_WRITTEN, CatalogMigrationFlow, MigrationReport, MigrationRequest,
)
from .services import FixedNewCatalog, FixedOldCatalogExport


@dataclass(frozen=True)
class MigrationProgress:
    records_read: int
    records_written: int


def flow_id_for(migration_number: int) -> str:
    return f"catalog-migration-{migration_number}"


class MigrationController:
    """User actions: start_migration. Reads: get_progress, wait_for_report."""

    def __init__(self, client: AsyncClient, flow: CatalogMigrationFlow) -> None:
        self._client = client
        self._flow = flow

    async def start_migration(self, migration_number: int, branch_id: str) -> str:
        # Stable Flow ID and request ID: repeating the call is harmless.
        return await self._client.start_flow(
            self._flow,
            flow_id_for(migration_number),
            MigrationRequest(migration_number, branch_id),
            StartFlowOptions(
                request_id=f"start-migration-{migration_number}",
                ignore_already_started=True,
                id_reuse_policy=IdReusePolicy.DISALLOW,
            ),
        )

    async def get_progress(self, migration_number: int) -> MigrationProgress:
        values = await self._client.get_attributes(
            flow_id_for(migration_number), RECORDS_READ, RECORDS_WRITTEN
        )
        return MigrationProgress(values.get(RECORDS_READ, 0), values.get(RECORDS_WRITTEN, 0))

    async def wait_for_report(self, migration_number: int) -> MigrationReport:
        while True:
            try:
                result = await self._client.wait_for_flow(
                    flow_id_for(migration_number), timedelta(seconds=30)
                )
            except LongPollTimeoutError:
                continue  # still running
            if result.status is not FlowStatus.COMPLETED:
                raise RuntimeError(f"migration ended as {result.status}: {result.error_message}")
            return result.completions[0].decode(MigrationReport)


async def main(server: str, migration_number: int, branch_id: str) -> None:
    flow = CatalogMigrationFlow(FixedOldCatalogExport(), FixedNewCatalog())
    registry = Registry([flow], allow_async_handlers=True)
    cache = open_blob_cache(BlobCacheConfig(".dex-blob-cache", 1 << 30))
    worker = AsyncWorker(
        registry, cache,
        WorkerOptions(server_address=server, pull=PullWorkerOptions(max_concurrent_tasks=8)),
    )
    client = AsyncClient(registry, cache, ClientOptions(server_address=server))
    worker_task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        controller = MigrationController(client, flow)
        await controller.start_migration(migration_number, branch_id)
        print("progress:", await controller.get_progress(migration_number))
        print("report:", await controller.wait_for_report(migration_number))
        print("progress:", await controller.get_progress(migration_number))
    finally:
        await worker.close()
        await worker_task
        await client.close()
        cache.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--server", default="127.0.0.1:8801")
    parser.add_argument("--migration", type=int, default=1)
    parser.add_argument("--branch", default="central")
    args = parser.parse_args()
    asyncio.run(main(args.server, args.migration, args.branch))
