"""Worker process: `python -m travel_assistant.worker` (env DEX_SERVER_ADDRESS, DEX_TEST_SERVICES_URL)."""
from __future__ import annotations

import asyncio
import signal

from dex import AsyncWorker, PullWorkerOptions, WorkerOptions

from .app import REGISTRY, open_cache, server_address


async def main() -> None:
    cache = open_cache()
    worker = AsyncWorker(REGISTRY, cache, WorkerOptions(
        server_address=server_address(), pull=PullWorkerOptions(max_concurrent_tasks=16)))
    task = asyncio.create_task(worker.start())
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, stop.set)
    try:
        await worker.wait_pull_registered(timeout=30)
        print("worker ready", flush=True)
        done, _ = await asyncio.wait({task, asyncio.create_task(stop.wait())}, return_when=asyncio.FIRST_COMPLETED)
        if task in done:
            task.result()
    finally:
        await worker.close()
        await asyncio.gather(task, return_exceptions=True)
        cache.close()


if __name__ == "__main__":
    asyncio.run(main())
