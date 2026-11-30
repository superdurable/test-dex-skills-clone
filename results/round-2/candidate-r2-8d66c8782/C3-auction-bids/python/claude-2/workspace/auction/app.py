"""Composition: one Registry, one Worker, one Client."""

from __future__ import annotations

import asyncio
import tempfile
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
from .service import AuctionService


@asynccontextmanager
async def running_auction_house(server_address: str) -> AsyncIterator[AuctionService]:
    flow = AuctionLotFlow()
    registry = Registry([flow])
    with tempfile.TemporaryDirectory(prefix="auction-blobs-") as cache_dir:
        cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
        worker = AsyncWorker(registry, cache, WorkerOptions(server_address=server_address))
        client = AsyncClient(registry, cache, ClientOptions(server_address=server_address))
        worker_task = asyncio.create_task(worker.start())
        try:
            await worker.wait_pull_registered(timeout=30)
            yield AuctionService(client, flow)
        finally:
            await worker.close()
            await worker_task
            await client.close()
            cache.close()
