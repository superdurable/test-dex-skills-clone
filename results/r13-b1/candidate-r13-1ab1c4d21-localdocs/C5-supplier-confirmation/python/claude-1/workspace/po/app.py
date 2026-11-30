"""Composition: registry, blob cache, worker. `python -m po.app` runs the Worker."""
import asyncio
import os
import signal

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, PullWorkerOptions,
    Registry, WorkerOptions, open_blob_cache,
)

from .flow import PurchaseOrderFlow

SERVER_ADDRESS = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")
PURCHASE_ORDER_FLOW = PurchaseOrderFlow()


def build():
    cache = open_blob_cache(BlobCacheConfig(os.environ.get("DEX_BLOB_CACHE", ".dex-blob-cache"), 1 << 28))
    registry = Registry([PURCHASE_ORDER_FLOW], allow_async_handlers=True)
    return registry, cache


async def main() -> None:
    registry, cache = build()
    worker = AsyncWorker(registry, cache, WorkerOptions(
        server_address=SERVER_ADDRESS, pull=PullWorkerOptions(max_concurrent_tasks=8)))
    task = asyncio.create_task(worker.start())
    stop = asyncio.Event()
    for s in (signal.SIGINT, signal.SIGTERM):
        asyncio.get_running_loop().add_signal_handler(s, stop.set)
    try:
        await worker.wait_pull_registered(timeout=30)
        print("worker ready", flush=True)
        await stop.wait()
    finally:
        await worker.close()
        await task
        cache.close()


if __name__ == "__main__":
    asyncio.run(main())
