"""Composition: one Registry, Worker and Client around the dispatch Flow."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from dex import (
    AsyncClient,
    AsyncWorker,
    BlobCacheConfig,
    ClientOptions,
    PullWorkerOptions,
    Registry,
    WorkerOptions,
    open_blob_cache,
)

from .flow import AmbulanceDispatchFlow
from .services import Services


@asynccontextmanager
async def running_application(
    server_address: str, services: Services, blob_cache_dir: str
) -> AsyncIterator[tuple[AsyncClient, AmbulanceDispatchFlow]]:
    flow = AmbulanceDispatchFlow(services)
    cache = open_blob_cache(BlobCacheConfig(blob_cache_dir, 1 << 28))
    registry = Registry([flow], allow_async_handlers=True)
    worker = AsyncWorker(
        registry,
        cache,
        WorkerOptions(
            server_address=server_address,
            pull=PullWorkerOptions(max_concurrent_tasks=16),
        ),
    )
    client = AsyncClient(registry, cache, ClientOptions(server_address=server_address))
    worker_task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        yield client, flow
    finally:
        await worker.close()
        await worker_task
        await client.close()
        cache.close()
