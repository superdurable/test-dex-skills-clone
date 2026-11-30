"""Composition: Registry, Worker, Client."""
from __future__ import annotations

import asyncio
import os
import signal

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, PullWorkerOptions,
    Registry, WorkerOptions, open_blob_cache,
)

from marking.flows import GRADING_FLOW, SERVICES, SESSION_FLOW

SERVER_ADDRESS = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")
BLOB_DIR = os.environ.get("MARKING_BLOB_CACHE", ".marking-blob-cache")


def build_registry() -> Registry:
    return Registry([SESSION_FLOW, GRADING_FLOW], allow_async_handlers=True)


async def run_worker() -> None:
    cache = open_blob_cache(BlobCacheConfig(BLOB_DIR + "-worker", 1 << 28))
    registry = build_registry()
    options = ClientOptions(server_address=SERVER_ADDRESS)
    worker = AsyncWorker(
        registry, cache,
        WorkerOptions(server_address=SERVER_ADDRESS, pull=PullWorkerOptions(max_concurrent_tasks=64)),
    )
    client = AsyncClient(registry, cache, options)
    SERVICES.client = client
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
        await client.close()
        cache.close()


if __name__ == "__main__":
    asyncio.run(run_worker())
