import asyncio
import os
import signal
from datetime import timedelta

import httpx
from dex import AsyncWorker, PullWorkerOptions, WorkerOptions

from .runtime import Runtime


async def run() -> None:
    url = os.environ["DEX_TEST_SERVICES_URL"].rstrip("/") + "/"
    shutdown = asyncio.Event()
    loop = asyncio.get_running_loop()
    for signum in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(signum, shutdown.set)

    async with httpx.AsyncClient(base_url=url, timeout=None) as scoring, Runtime(scoring) as runtime:
        worker = AsyncWorker(
            runtime.registry,
            runtime.cache,
            WorkerOptions(
                server_address=runtime.address,
                pull=PullWorkerOptions(
                    max_concurrent_tasks=64,
                    reserved_rpc_tasks=8,
                    stop_drain_timeout=timedelta(seconds=5),
                ),
            ),
        )
        worker_task = asyncio.create_task(worker.start())
        stop_task = asyncio.create_task(shutdown.wait())
        try:
            await worker.wait_pull_registered(timeout=30)
            print(f"Exam marking worker ready on {runtime.address}", flush=True)
            await asyncio.wait((worker_task, stop_task), return_when=asyncio.FIRST_COMPLETED)
        finally:
            stop_task.cancel()
            await worker.close()
            await worker_task


def main() -> None:
    asyncio.run(run())


if __name__ == "__main__":
    main()
