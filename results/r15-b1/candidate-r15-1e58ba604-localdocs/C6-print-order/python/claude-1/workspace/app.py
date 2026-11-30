"""Worker process: python app.py  (env DEX_SERVER_ADDRESS, default 127.0.0.1:8801)."""
import asyncio, os, signal

from dex import AsyncWorker, BlobCacheConfig, PullWorkerOptions, Registry, WorkerOptions, open_blob_cache
from order_flow import PrintOrderFlow

FLOW = PrintOrderFlow()  # one instance shared by Registry and Client
REGISTRY = Registry([FLOW], allow_async_handlers=True)


def server_address() -> str:
    return os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")


async def main() -> None:
    cache = open_blob_cache(BlobCacheConfig(".dex-blob-cache", 1 << 28))
    worker = AsyncWorker(REGISTRY, cache, WorkerOptions(
        server_address=server_address(),
        pull=PullWorkerOptions(max_concurrent_tasks=256)))
    task = asyncio.create_task(worker.start())
    await worker.wait_pull_registered(timeout=30)
    stop = asyncio.Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        asyncio.get_running_loop().add_signal_handler(sig, stop.set)
    print("worker ready", flush=True)
    await stop.wait()
    await worker.close()
    await task
    cache.close()


if __name__ == "__main__":
    asyncio.run(main())
