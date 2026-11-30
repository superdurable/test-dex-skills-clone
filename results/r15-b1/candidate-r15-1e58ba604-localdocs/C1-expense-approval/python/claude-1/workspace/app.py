"""Composition: registry, worker, client."""
import asyncio

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, PullWorkerOptions, Registry,
    WorkerOptions, open_blob_cache,
)

from expense_claim_flow import ExpenseClaimFlow

FLOW = ExpenseClaimFlow()


def build(address: str, cache_dir: str):
    cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
    registry = Registry([FLOW], allow_async_handlers=True)
    worker = AsyncWorker(registry, cache, WorkerOptions(
        server_address=address, pull=PullWorkerOptions(max_concurrent_tasks=16)))
    client = AsyncClient(registry, cache, ClientOptions(server_address=address))
    return cache, worker, client


async def run_worker(address: str, cache_dir: str) -> None:
    cache, worker, client = build(address, cache_dir)
    task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        print("worker ready", flush=True)
        await task
    finally:
        await worker.close()
        await asyncio.gather(task, return_exceptions=True)
        await client.close()
        cache.close()
