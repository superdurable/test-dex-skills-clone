"""Composition: one Registry, one Worker, one Client."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from dex import (
    AsyncClient,
    AsyncWorker,
    BlobCacheConfig,
    ClientOptions,
    Registry,
    WorkerOptions,
    open_blob_cache,
)

from .flow import AuctionLotFlow

LOT_FLOW = AuctionLotFlow()  # the single registered instance


@asynccontextmanager
async def running_application(
    server_address: str = "127.0.0.1:8080", cache_dir: str = ".dex-blob-cache"
) -> AsyncIterator[AsyncClient]:
    cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
    registry = Registry([LOT_FLOW], allow_async_handlers=True)
    worker = AsyncWorker(registry, cache, WorkerOptions(server_address=server_address))
    client = AsyncClient(registry, cache, ClientOptions(server_address=server_address))
    task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        yield client
    finally:
        await worker.close()
        await task
        await client.close()
        cache.close()
