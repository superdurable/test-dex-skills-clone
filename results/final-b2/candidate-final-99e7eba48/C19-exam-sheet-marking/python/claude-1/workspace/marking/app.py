"""Composition: one Registry, one Worker, one Client."""
import asyncio
from contextlib import asynccontextmanager
from collections.abc import AsyncIterator
from dataclasses import dataclass

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, PullWorkerOptions,
    Registry, WorkerOptions, open_blob_cache,
)

from marking.gateway import Gateway
from marking.grading_flow import SheetGradingFlow
from marking.services import ScoringService
from marking.session_flow import MarkingSessionFlow


@dataclass
class Application:
    client: AsyncClient
    gateway: Gateway


@asynccontextmanager
async def run_application(
    server_address: str, cache_dir: str = ".dex-blob-cache", scoring: ScoringService | None = None
) -> AsyncIterator[Application]:
    gateway = Gateway()
    gateway.session_flow = MarkingSessionFlow(gateway)
    gateway.grading_flow = SheetGradingFlow(scoring or ScoringService(), gateway)
    cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
    registry = Registry([gateway.session_flow, gateway.grading_flow], allow_async_handlers=True)
    worker = AsyncWorker(
        registry,
        cache,
        WorkerOptions(
            server_address=server_address,
            pull=PullWorkerOptions(max_concurrent_tasks=64),
        ),
    )
    client = AsyncClient(registry, cache, ClientOptions(server_address=server_address))
    gateway.client = client
    worker_task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        yield Application(client, gateway)
    finally:
        await worker.close()
        await worker_task
        await client.close()
        cache.close()
