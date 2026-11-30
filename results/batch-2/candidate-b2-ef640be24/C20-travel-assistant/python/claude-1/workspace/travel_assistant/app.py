"""Composition: one Registry shared by the Worker and the Client."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass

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

from .flow import TravelConversationFlow
from .services import FakeServices


@dataclass
class Application:
    flow: TravelConversationFlow
    client: AsyncClient
    services: FakeServices


@asynccontextmanager
async def run_worker(
    server_address: str, cache_dir: str, services: FakeServices | None = None
) -> AsyncIterator[Application]:
    """Run the Worker and yield a Client wired to the same registry."""
    services = services or FakeServices()
    flow = TravelConversationFlow(services)
    cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
    registry = Registry([flow], allow_async_handlers=True)
    worker = AsyncWorker(
        registry, cache,
        WorkerOptions(server_address=server_address, pull=PullWorkerOptions(max_concurrent_tasks=8)),
    )
    client = AsyncClient(registry, cache, ClientOptions(server_address=server_address))
    task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        yield Application(flow, client, services)
    finally:
        await worker.close()
        await task
        await client.close()
        cache.close()


def open_client(server_address: str, cache_dir: str) -> tuple[AsyncClient, TravelConversationFlow, object]:
    """A Client-only process (the controller). Its Registry needs the same Flow definition."""
    flow = TravelConversationFlow(FakeServices())
    cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
    registry = Registry([flow], allow_async_handlers=True)
    return AsyncClient(registry, cache, ClientOptions(server_address=server_address)), flow, cache
