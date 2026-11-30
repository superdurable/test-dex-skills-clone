"""Minimal controller: starts the Worker, accepts readings, reads progress.

Usage:  python controller.py            (runs a demo against DEX_SERVER_ADDRESS, default localhost:18801)
"""
from __future__ import annotations

import asyncio
import os
from dataclasses import dataclass

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, FlowAlreadyStartedError,
    FlowClosingError, FlowNotActiveOrNotFoundError, IdReusePolicy, PullWorkerOptions,
    Registry, StartFlowOptions, WorkerOptions, open_blob_cache,
)

from meter_flow import HANDLED_COUNT, LEAKS_SUSPECTED, MeterReadingsFlow, Reading


@dataclass(frozen=True)
class Progress:
    handled: int
    leaks_suspected: int


class MeterController:
    def __init__(self, server_address: str) -> None:
        self._flow = MeterReadingsFlow()  # one instance shared by Registry and Client calls
        self._cache = open_blob_cache(BlobCacheConfig(".dex-blob-cache", 1 << 28))
        self._registry = Registry([self._flow], allow_async_handlers=True)
        self._worker = AsyncWorker(
            self._registry, self._cache,
            WorkerOptions(server_address=server_address,
                          pull=PullWorkerOptions(max_concurrent_tasks=64)),
        )
        self._client = AsyncClient(self._registry, self._cache,
                                   ClientOptions(server_address=server_address))
        self._task: asyncio.Task | None = None

    async def start(self) -> None:
        self._task = asyncio.create_task(self._worker.start())
        await self._worker.wait_pull_registered(timeout=30)

    async def close(self) -> None:
        await self._worker.close()
        if self._task:
            await self._task
        await self._client.close()
        self._cache.close()

    async def submit_reading(self, reading: Reading) -> None:
        """User action: a reading arrives. Returns once Dex has durably accepted it
        (not once handled). Safe to call again for the same reading."""
        key = f"{reading.meter_id}:{reading.sequence}"
        for attempt in range(20):
            try:
                # Starts a run if the meter has none active. The request ID makes a resend of the
                # same reading that started the latest run return that run.
                await self._client.start_flow(
                    self._flow, reading.meter_id, reading,
                    StartFlowOptions(id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING,
                                     request_id=f"start:{key}", ignore_already_started=True),
                )
                return
            except FlowAlreadyStartedError:
                pass  # a run is active (started by another reading): queue behind its readings
            try:
                await self._client.invoke_rpc(
                    self._flow.submit_reading, reading.meter_id, reading,
                    options=_rpc_options(f"publish:{key}"),
                )
                return
            except (FlowNotActiveOrNotFoundError, FlowClosingError):
                await asyncio.sleep(min(0.05 * (attempt + 1), 0.5))  # run just closed: start anew
        raise RuntimeError(f"reading {key} not confirmed; send it again")

    async def progress(self, meter_id: str) -> Progress:
        """Operator read: readings handled in the meter's current (or latest) burst."""
        values = await self._client.get_attributes(meter_id, HANDLED_COUNT, LEAKS_SUSPECTED)
        return Progress(values.get(HANDLED_COUNT, 0), values.get(LEAKS_SUSPECTED, 0))

    async def is_idle(self, meter_id: str) -> bool:
        return (await self._client.describe_flow(meter_id)).status.value != "running"


def _rpc_options(request_id: str):
    from dex import RPCInvokeOptions
    return RPCInvokeOptions(request_id=request_id)


async def _demo() -> None:
    controller = MeterController(os.environ.get("DEX_SERVER_ADDRESS", "localhost:18801"))
    await controller.start()
    try:
        meter = f"M-demo-{os.getpid()}"
        readings = [Reading(meter, s, 10.0 + s) for s in range(1, 51)]
        # burst of 50, with every reading sent twice (gateway resend), concurrently
        await asyncio.gather(*(controller.submit_reading(r) for r in readings + readings))
        for _ in range(120):
            print(meter, await controller.progress(meter))
            if (await controller.progress(meter)).handled >= 50:
                break
            await asyncio.sleep(1)
    finally:
        await controller.close()


if __name__ == "__main__":
    asyncio.run(_demo())
