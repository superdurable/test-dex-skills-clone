"""Worker process: `python -m parking_sync.worker`."""
import asyncio
import signal

from dex import AsyncWorker, PullWorkerOptions, WorkerOptions

from .app import new_cache, new_registry, server_address


async def run() -> None:
    cache = new_cache()
    worker = AsyncWorker(
        new_registry(), cache,
        WorkerOptions(server_address=server_address(), pull=PullWorkerOptions(max_concurrent_tasks=16)),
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


def main() -> None:
    asyncio.run(run())


if __name__ == "__main__":
    main()
