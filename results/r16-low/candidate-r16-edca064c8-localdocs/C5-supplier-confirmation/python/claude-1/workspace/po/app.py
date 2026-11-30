"""Worker process: python -m po.app  (env DEX_SERVER_ADDRESS, default 127.0.0.1:8801)."""
import asyncio
import os
import signal

from dex import AsyncWorker, BlobCacheConfig, PullWorkerOptions, Registry, WorkerOptions, open_blob_cache

from po.flow import PURCHASE_ORDER_FLOW


async def main() -> None:
    address = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")
    cache = open_blob_cache(BlobCacheConfig(os.environ.get("PO_BLOB_CACHE", ".dex-blob-cache-worker"), 1 << 28))
    registry = Registry([PURCHASE_ORDER_FLOW], allow_async_handlers=True)
    worker = AsyncWorker(
        registry, cache,
        WorkerOptions(server_address=address, pull=PullWorkerOptions(max_concurrent_tasks=16)),
    )
    task = asyncio.create_task(worker.start())
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, stop.set)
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
