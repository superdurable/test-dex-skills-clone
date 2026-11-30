"""Composition: one Flow instance, one Registry, shared by Worker and Client."""
import asyncio
import os

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, PullWorkerOptions,
    Registry, WorkerOptions, open_blob_cache,
)

from .flow import VisaApplicationFlow

VISA_FLOW = VisaApplicationFlow()
REGISTRY = Registry([VISA_FLOW], allow_async_handlers=True)


def server_address() -> str:
    return os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")


def open_cache():
    return open_blob_cache(BlobCacheConfig(os.environ.get("DEX_CACHE_DIR", ".dex-blob-cache"), 1 << 28))


def make_client(cache) -> AsyncClient:
    return AsyncClient(REGISTRY, cache, ClientOptions(server_address=server_address()))


async def run_worker() -> None:
    cache = open_cache()
    worker = AsyncWorker(REGISTRY, cache, WorkerOptions(
        server_address=server_address(), pull=PullWorkerOptions(max_concurrent_tasks=16)))
    task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        print("worker ready", flush=True)
        await task
    finally:
        await worker.close()
        await asyncio.gather(task, return_exceptions=True)
        cache.close()
