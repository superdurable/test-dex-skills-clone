"""Minimal controller: starts a migration, reads progress, waits for the report.

Usage: python controller.py <server_address> <migration_number> <branch>
"""
import asyncio
import sys
from datetime import timedelta

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, IdReusePolicy,
    Registry, StartFlowOptions, WorkerOptions, open_blob_cache,
)

from flow import RECORDS_READ, RECORDS_WRITTEN, CatalogMigrationFlow, MigrationReport, MigrationRequest

FLOW = CatalogMigrationFlow()


def flow_id_for(migration_number: int) -> str:
    return f"catalog-migration-{migration_number}"


async def start_migration(client: AsyncClient, request: MigrationRequest) -> str:
    """User action: start a migration (idempotent per migration number)."""
    return await client.start_flow(
        FLOW, flow_id_for(request.migration_number), request,
        StartFlowOptions(
            request_id=f"start-migration-{request.migration_number}",
            ignore_already_started=True,
            id_reuse_policy=IdReusePolicy.DISALLOW,
        ),
    )


async def get_progress(client: AsyncClient, migration_number: int) -> tuple[int, int]:
    """Librarian view: (records read, records written)."""
    values = await client.get_attributes(flow_id_for(migration_number), RECORDS_READ, RECORDS_WRITTEN)
    return values.get(RECORDS_READ, 0), values.get(RECORDS_WRITTEN, 0)


async def wait_for_report(client: AsyncClient, migration_number: int) -> MigrationReport:
    while True:
        try:
            result = await client.wait_for_flow(flow_id_for(migration_number), timedelta(seconds=30))
            return result.single_output(MigrationReport)
        except Exception as error:  # long-poll expiry: still running, ask again
            if type(error).__name__ != "LongPollTimeoutError":
                raise
            print("progress", await get_progress(client, migration_number))


async def main(address: str, number: int, branch: str) -> None:
    cache = open_blob_cache(BlobCacheConfig(".dex-blob-cache", 1 << 28))
    registry = Registry([FLOW], allow_async_handlers=True)
    worker = AsyncWorker(registry, cache, WorkerOptions(server_address=address))
    client = AsyncClient(registry, cache, ClientOptions(server_address=address))
    task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        await start_migration(client, MigrationRequest(number, branch))
        print("progress", await get_progress(client, number))
        print("report", await wait_for_report(client, number))
        print("progress", await get_progress(client, number))
    finally:
        await worker.close()
        await task
        await client.close()
        cache.close()


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1], int(sys.argv[2]), sys.argv[3]))
