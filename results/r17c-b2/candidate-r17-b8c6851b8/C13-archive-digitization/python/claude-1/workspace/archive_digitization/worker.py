"""Worker process: python -m archive_digitization.worker"""
import asyncio
import os
import signal

from dex import (
    AsyncWorker, BlobCacheConfig, PullWorkerOptions, Registry, WorkerOptions,
    open_blob_cache,
)

from .flow import DigitizationFlow

SERVER = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")
BLOB_DIR = os.environ.get("DEX_BLOB_CACHE_DIR", ".dex-blob-cache")


async def run() -> None:
    cache = open_blob_cache(BlobCacheConfig(BLOB_DIR, 1 << 28))
    registry = Registry([DigitizationFlow()], allow_async_handlers=True)
    worker = AsyncWorker(
        registry, cache,
        WorkerOptions(server_address=SERVER, pull=PullWorkerOptions(max_concurrent_tasks=64)),
    )
    task = asyncio.create_task(worker.start())
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, stop.set)
    try:
        await worker.wait_pull_registered(timeout=30)
        print("worker ready", flush=True)
        await asyncio.wait({task, asyncio.create_task(stop.wait())}, return_when=asyncio.FIRST_COMPLETED)
    finally:
        await worker.close()
        await task
        cache.close()


def main() -> None:
    asyncio.run(run())


if __name__ == "__main__":
    main()
