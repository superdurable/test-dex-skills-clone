"""The travel assistant process: a Dex Worker serving TravelAssistantFlow.

    DEX_SERVER_ADDRESS=127.0.0.1:8801 DEX_TEST_SERVICES_URL=... python app.py
"""

import asyncio
import os
import signal

from dex import (
    AsyncWorker,
    BlobCacheConfig,
    PullWorkerOptions,
    Registry,
    WorkerOptions,
    open_blob_cache,
)

from travel_flow import TravelAssistantFlow


def server_address() -> str:
    return os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")


def make_registry() -> tuple[Registry, TravelAssistantFlow]:
    flow = TravelAssistantFlow()  # one instance, shared by the Worker and every Client
    return Registry([flow], allow_async_handlers=True), flow


async def main() -> None:
    cache = open_blob_cache(BlobCacheConfig(os.environ.get("DEX_BLOB_CACHE", ".dex-blob-cache-worker"), 1 << 30))
    registry, _ = make_registry()
    worker = AsyncWorker(
        registry,
        cache,
        WorkerOptions(server_address=server_address(), pull=PullWorkerOptions(max_concurrent_tasks=32)),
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
