"""Composition: one Flow instance, one Registry, one Worker, one Client."""
import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, Registry,
    WorkerOptions, open_blob_cache,
)

from .controller import PurchaseOrderController
from .flow import PurchaseOrderFlow


@asynccontextmanager
async def running_application(
    server_address: str, flow: PurchaseOrderFlow | None = None, cache_dir: str = ".dex-blob-cache",
) -> AsyncIterator[PurchaseOrderController]:
    flow = flow or PurchaseOrderFlow()
    cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
    registry = Registry([flow], allow_async_handlers=True)
    worker = AsyncWorker(registry, cache, WorkerOptions(server_address=server_address))
    client = AsyncClient(registry, cache, ClientOptions(server_address=server_address))
    worker_task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        yield PurchaseOrderController(client, flow)
    finally:
        await worker.close()
        await worker_task
        await client.close()
        cache.close()
