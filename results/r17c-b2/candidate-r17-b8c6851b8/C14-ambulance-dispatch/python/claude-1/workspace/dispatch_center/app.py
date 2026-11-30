"""Worker process."""
from __future__ import annotations

import asyncio
import os

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, PullWorkerOptions,
    Registry, WorkerOptions, open_blob_cache,
)

from .flow import AmbulanceDispatchFlow

FLOW = AmbulanceDispatchFlow()


def server_address() -> str:
    return os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")


def new_registry() -> Registry:
    return Registry([FLOW], allow_async_handlers=True)


async def run_worker() -> None:
    cache = open_blob_cache(
        BlobCacheConfig(os.environ.get("DEX_BLOB_CACHE_DIR", ".dex-blob-cache"), 1 << 28)
    )
    worker = AsyncWorker(
        new_registry(), cache,
        WorkerOptions(server_address=server_address(),
                      pull=PullWorkerOptions(max_concurrent_tasks=32)),
    )
    task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        print("worker ready", flush=True)
        await task
    finally:
        await worker.close()
        cache.close()


def main() -> None:
    try:
        asyncio.run(run_worker())
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
