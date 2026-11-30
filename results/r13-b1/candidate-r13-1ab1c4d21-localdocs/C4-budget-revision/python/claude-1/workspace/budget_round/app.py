import asyncio
import os
from dex import (AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, PullWorkerOptions,
                 Registry, WorkerOptions, open_blob_cache)
from .flow import BudgetRevisionRoundFlow

FLOW = BudgetRevisionRoundFlow()


def make(address: str, cache_dir: str):
    cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
    registry = Registry([FLOW], allow_async_handlers=True)
    return cache, registry


async def run_worker(address: str, cache_dir: str) -> None:
    cache, registry = make(address, cache_dir)
    worker = AsyncWorker(registry, cache, WorkerOptions(
        server_address=address, pull=PullWorkerOptions(max_concurrent_tasks=64)))
    task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        print("worker ready", flush=True)
        await task
    finally:
        await worker.close()
        cache.close()


def make_client(address: str, cache_dir: str):
    cache, registry = make(address, cache_dir)
    return AsyncClient(registry, cache, ClientOptions(server_address=address)), cache
