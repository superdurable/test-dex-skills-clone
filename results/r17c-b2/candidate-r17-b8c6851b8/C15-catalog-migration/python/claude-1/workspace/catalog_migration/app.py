"""Worker process + controller CLI.

  python -m catalog_migration.app worker
  python -m catalog_migration.app start  <migration_number> <branch_id>
  python -m catalog_migration.app status <migration_number>
  python -m catalog_migration.app wait   <migration_number>
Env: DEX_SERVER_ADDRESS (default 127.0.0.1:8801), DEX_TEST_SERVICES_URL.
"""
from __future__ import annotations

import asyncio
import os
import sys
from datetime import timedelta

from dex import (AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, PullWorkerOptions,
                 Registry, StartFlowOptions, WorkerOptions, open_blob_cache)

from .flow import (MIGRATION_FLOW, RECORDS_READ, RECORDS_WRITTEN, MigrationRequest,
                   MigrationResult)

ADDR = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")


def flow_id(n: int) -> str:
    return f"catalog-migration-{n}"


def make(cache_dir: str = ".dex-blob-cache"):
    cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
    registry = Registry([MIGRATION_FLOW], allow_async_handlers=True)
    return cache, registry


async def run_worker() -> None:
    cache, registry = make()
    worker = AsyncWorker(registry, cache, WorkerOptions(
        server_address=ADDR, pull=PullWorkerOptions(max_concurrent_tasks=8)))
    task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        print("worker ready", flush=True)
        await task
    finally:
        await worker.close()
        cache.close()


async def with_client(fn):
    cache, registry = make("/tmp/catalog-migration-client-cache")
    client = AsyncClient(registry, cache, ClientOptions(server_address=ADDR))
    try:
        return await fn(client)
    finally:
        await client.close()
        cache.close()


async def start(client: AsyncClient, n: int, branch: str):
    # Request ID derived from the logical request: repeated starts are idempotent.
    from dex import StartFlowOptions
    opts = StartFlowOptions()
    return await client.start_flow(MIGRATION_FLOW, flow_id(n), MigrationRequest(n, branch), opts)


async def status(client: AsyncClient, n: int) -> dict:
    v = await client.get_attributes(flow_id(n), RECORDS_READ, RECORDS_WRITTEN)
    info = await client.describe_flow(flow_id(n))
    return {"migration": n, "records_read": v.get(RECORDS_READ, 0),
            "records_written": v.get(RECORDS_WRITTEN, 0), "status": str(info.status)}


async def wait(client: AsyncClient, n: int):
    while True:
        try:
            r = await client.wait_for_flow(flow_id(n), timedelta(seconds=60))
            return r.status, r.single_output(MigrationResult)
        except Exception as e:  # LongPollTimeoutError -> call again
            if type(e).__name__ != "LongPollTimeoutError":
                raise


def main() -> None:
    cmd = sys.argv[1]
    if cmd == "worker":
        asyncio.run(run_worker())
    elif cmd == "start":
        print(asyncio.run(with_client(lambda c: start(c, int(sys.argv[2]), sys.argv[3]))))
    elif cmd == "status":
        print(asyncio.run(with_client(lambda c: status(c, int(sys.argv[2])))))
    elif cmd == "wait":
        print(asyncio.run(with_client(lambda c: wait(c, int(sys.argv[2])))))


if __name__ == "__main__":
    main()
