"""Run the Worker for TravelConversationFlow. Usage: python -m travel.worker  (env DEX_SERVER_ADDRESS)."""
import asyncio
import os
import signal

from dex import AsyncWorker, BlobCacheConfig, PullWorkerOptions, Registry, WorkerOptions, open_blob_cache

from .flow import TravelConversationFlow


async def main() -> None:
    address = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")
    cache = open_blob_cache(BlobCacheConfig(os.environ.get("DEX_BLOB_CACHE", ".dex-blob-cache"), 1 << 28))
    registry = Registry([TravelConversationFlow()], allow_async_handlers=True)
    worker = AsyncWorker(registry, cache, WorkerOptions(
        server_address=address, pull=PullWorkerOptions(max_concurrent_tasks=32)))
    task = asyncio.create_task(worker.start())
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, stop.set)
    await worker.wait_pull_registered(timeout=30)
    print("worker ready", flush=True)
    await asyncio.wait({task, asyncio.ensure_future(stop.wait())}, return_when=asyncio.FIRST_COMPLETED)
    await worker.close()
    await task
    cache.close()


if __name__ == "__main__":
    asyncio.run(main())
