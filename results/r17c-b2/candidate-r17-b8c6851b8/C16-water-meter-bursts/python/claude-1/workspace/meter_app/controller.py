"""Minimal controller: starts the Worker, ingests readings, reads progress.

Run:  python -m meter_app.controller [--server host:port]   (demo)
"""
import argparse
import asyncio
import os

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, FlowAlreadyStartedError,
    FlowClosingError, FlowNotActiveOrNotFoundError, IdReusePolicy, PullWorkerOptions,
    Registry, RPCInvokeOptions, StartFlowOptions, WorkerOptions, open_blob_cache,
)

from .flow import MeterReadingFlow, Progress, Reading

FLOW = MeterReadingFlow()


class Controller:
    def __init__(self, server_address: str, cache_dir: str = ".dex-blob-cache") -> None:
        self.server_address = server_address
        self.cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
        self.registry = Registry([FLOW], allow_async_handlers=True)
        self.worker = AsyncWorker(self.registry, self.cache, WorkerOptions(
            server_address=server_address,
            pull=PullWorkerOptions(max_concurrent_tasks=64)))
        self.client = AsyncClient(self.registry, self.cache,
                                  ClientOptions(server_address=server_address))
        self._task: asyncio.Task | None = None

    async def start(self) -> None:
        self._task = asyncio.create_task(self.worker.start())
        await self.worker.wait_pull_registered(timeout=30)

    async def close(self) -> None:
        await self.worker.close()
        if self._task:
            await self._task
        await self.client.close()
        self.cache.close()

    async def submit(self, meter_id: str, sequence: int, volume_liters: float) -> bool:
        """Accept one reading (safe to call again for the same reading).

        True = accepted by a run (not necessarily handled yet)."""
        reading = Reading(meter_id, sequence, volume_liters)
        key = f"{meter_id}:{sequence}"
        for _ in range(5):
            try:
                await self.client.start_flow(
                    FLOW, meter_id, reading,
                    StartFlowOptions(id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING,
                                     request_id=f"start:{key}", ignore_already_started=True))
                return True
            except FlowAlreadyStartedError:
                pass  # a run is active: publish into it
            try:
                await self.client.invoke_rpc(
                    FLOW.submit_reading, meter_id, reading,
                    options=RPCInvokeOptions(request_id=f"publish:{key}"))
                return True
            except (FlowNotActiveOrNotFoundError, FlowClosingError):
                await asyncio.sleep(0.05)  # run just closed; start a new one
        raise RuntimeError(f"reading {key} not confirmed; send it again")

    async def progress(self, meter_id: str) -> Progress | None:
        """Handled / queued counts of the meter's current (or last) run; None if never seen."""
        try:
            return await self.client.invoke_rpc(FLOW.get_progress, meter_id)
        except (FlowNotActiveOrNotFoundError, FlowClosingError):
            return None


async def _demo(server: str) -> None:
    c = Controller(server)
    await c.start()
    try:
        meter = f"M-demo-{os.getpid()}"
        for i in range(1, 51):
            await c.submit(meter, i, 10.0 + i)
        await c.submit(meter, 7, 17.0)  # duplicate delivery
        while True:
            p = await c.progress(meter)
            print(p)
            if p and p.handled >= 50 and p.queued == 0:
                break
            await asyncio.sleep(1)
    finally:
        await c.close()


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--server", default=os.environ.get("DEX_SERVER", "127.0.0.1:8801"))
    asyncio.run(_demo(ap.parse_args().server))
