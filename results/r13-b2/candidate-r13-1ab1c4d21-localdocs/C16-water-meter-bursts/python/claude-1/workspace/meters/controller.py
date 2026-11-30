"""Minimal controller: starts the process, triggers actions, reads state.

Actions: submit_reading (gateway hand-off), plus progress reads.
Run `python -m meters.controller` for a demo burst.
"""
import asyncio
import os
import sys
from dataclasses import dataclass

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, FlowAlreadyStartedError,
    FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowStatus, IdReusePolicy,
    PullWorkerOptions, Registry, RpcLockConflictError, StartFlowOptions, WorkerOptions,
    open_blob_cache,
)

from .flow import DONE, LEAKS, RECEIVED, MeterReadingsFlow, Reading

FLOW = MeterReadingsFlow()


def flow_id(meter_id: str) -> str:
    return f"meter-{meter_id}"


@dataclass(frozen=True)
class Progress:
    received: int
    done: int
    leaks_suspected: int
    active: bool  # a run is currently handling readings; counts are for the current/latest burst


class Controller:
    def __init__(self, server_address: str, cache_dir: str = ".dex-blob-cache") -> None:
        self._addr = server_address
        self._cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
        self._registry = Registry([FLOW], allow_async_handlers=True)
        self._worker = AsyncWorker(self._registry, self._cache, WorkerOptions(
            server_address=server_address, pull=PullWorkerOptions(max_concurrent_tasks=64)))
        self._client = AsyncClient(self._registry, self._cache, ClientOptions(server_address=server_address))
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
        """Accept one reading (safe to repeat for the same meter+sequence).

        Returns once the reading is durably accepted by a run (not yet handled).
        """
        fid = flow_id(reading.meter_id)
        rid = f"reading:{reading.meter_id}:{reading.sequence}"
        delay = 0.05
        for _ in range(200):
            try:
                await self._client.start_flow(FLOW, fid, reading, StartFlowOptions(
                    id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING,
                    request_id=rid, ignore_already_started=True,
                ).with_attribute(RECEIVED, 1))
                return
            except FlowAlreadyStartedError:
                pass  # a run is active: publish to it
            try:
                from dex import RPCInvokeOptions
                await self._client.invoke_rpc(FLOW.submit_reading, fid, reading,
                                              options=RPCInvokeOptions(request_id=rid))
                return
            except (FlowNotActiveOrNotFoundError, FlowClosingError):
                continue  # run just closed: start a new one
            except RpcLockConflictError:
                await asyncio.sleep(delay)
                delay = min(delay * 2, 1.0)
        raise RuntimeError(f"reading {rid} not confirmed; caller must resend")

    async def progress(self, meter_id: str) -> Progress | None:
        """Counts of the latest run (running or retained closed) for the meter."""
        try:
            v = await self._client.get_attributes(flow_id(meter_id), RECEIVED, DONE, LEAKS)
            info = await self._client.describe_flow(flow_id(meter_id))
        except FlowNotFoundError:
            return None
        return Progress(v.get(RECEIVED, 0), v.get(DONE, 0), v.get(LEAKS, 0),
                        info.status == FlowStatus.RUNNING)


async def main() -> None:
    addr = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")
    meter = sys.argv[1] if len(sys.argv) > 1 else "M-1001"
    n = int(sys.argv[2]) if len(sys.argv) > 2 else 50
    c = Controller(addr)
    await c.start()
    try:
        readings = [Reading(meter, i, 10.0 + i) for i in range(1, n + 1)]
        await asyncio.gather(*(c.submit_reading(r) for r in readings + readings[:5]))  # incl. resends
        while True:
            p = await c.progress(meter)
            print(p)
            if p and not p.active:
                break
            await asyncio.sleep(0.5)
    finally:
        await c.close()


if __name__ == "__main__":
    asyncio.run(main())
