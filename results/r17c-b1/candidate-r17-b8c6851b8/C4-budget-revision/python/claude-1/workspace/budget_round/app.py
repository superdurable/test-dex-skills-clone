"""Worker + Client wiring."""
import asyncio
import contextlib
from collections.abc import AsyncIterator

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, PullWorkerOptions,
    Registry, WorkerOptions, open_blob_cache,
)

from .flow import ROUND_FLOW


@contextlib.asynccontextmanager
async def client_only(address: str, cache_dir: str = ".dex-blob-cache") -> AsyncIterator[AsyncClient]:
    cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
    registry = Registry([ROUND_FLOW], allow_async_handlers=True)
    client = AsyncClient(registry, cache, ClientOptions(server_address=address))
    try:
        yield client
    finally:
        await client.close()
        cache.close()


async def run_worker(address: str, cache_dir: str = ".dex-blob-cache") -> None:
    cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
    registry = Registry([ROUND_FLOW], allow_async_handlers=True)
    worker = AsyncWorker(registry, cache, WorkerOptions(
        server_address=address, pull=PullWorkerOptions(max_concurrent_tasks=64)))
    task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        print("worker ready", flush=True)
        await task
    finally:
        await worker.close()
        with contextlib.suppress(BaseException):
            await task
        cache.close()
