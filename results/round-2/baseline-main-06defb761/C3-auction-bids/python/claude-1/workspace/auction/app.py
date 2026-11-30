"""Composition: Registry, Worker, Client."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, PullWorkerOptions,
    Registry, WorkerOptions, open_blob_cache,
)

from auction.flow import AuctionFlow


@dataclass
class Application:
    flow: AuctionFlow
    client: AsyncClient
    worker: AsyncWorker
    _task: asyncio.Task
    _cache: object

    async def close(self) -> None:
        await self.worker.close()
        await self._task
        await self.client.close()
        self._cache.close()  # type: ignore[attr-defined]


async def start_application(
    server_address: str,
    cache_dir: str,
    flow: AuctionFlow | None = None,
) -> Application:
    flow = flow or AuctionFlow()
    cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
    registry = Registry([flow], allow_async_handlers=True)
    worker = AsyncWorker(
        registry, cache,
        WorkerOptions(server_address=server_address,
                      pull=PullWorkerOptions(max_concurrent_tasks=16)),
    )
    client = AsyncClient(registry, cache, ClientOptions(server_address=server_address))
    task = asyncio.create_task(worker.start())
    await worker.wait_pull_registered(timeout=30)
    return Application(flow, client, worker, task, cache)
