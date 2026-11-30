"""Composition: one Registry, Worker and Client wiring."""
import asyncio
from contextlib import asynccontextmanager

from dex import (AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, PullWorkerOptions,
                 Registry, WorkerOptions, open_blob_cache)

from .flow import AuctionLotFlow

LOT_FLOW = AuctionLotFlow()   # the single registered instance


@asynccontextmanager
async def running(address: str, cache_dir: str, with_worker: bool = True):
    cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
    registry = Registry([LOT_FLOW], allow_async_handlers=True)
    client = AsyncClient(registry, cache, ClientOptions(server_address=address))
    worker = task = None
    try:
        if with_worker:
            worker = AsyncWorker(registry, cache, WorkerOptions(
                server_address=address, pull=PullWorkerOptions(max_concurrent_tasks=16)))
            task = asyncio.create_task(worker.start())
            await worker.wait_pull_registered(timeout=30)
        yield client
    finally:
        if worker is not None:
            await worker.close()
            await task
        await client.close()
        cache.close()
