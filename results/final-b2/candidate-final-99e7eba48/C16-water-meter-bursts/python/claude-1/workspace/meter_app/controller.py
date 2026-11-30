"""Minimal controller: composition, ingest of readings, progress reads."""
import asyncio
import sys
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, FlowAlreadyStartedError,
    FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError, IdReusePolicy,
    PullWorkerOptions, Registry, RPCInvokeOptions, RpcLockConflictError, StartFlowOptions,
    WorkerOptions, open_blob_cache,
)

from .flow import (
    ACCEPTED_SEQUENCES, FAILED, HANDLED, RECEIVED, MeterReadingFlow, Reading,
)
from .services import ConsumptionService, LeakDetectionService

MAX_INGEST_ATTEMPTS = 20
BACKOFF_SECONDS = 0.05


@dataclass(frozen=True)
class MeterProgress:
    received: int
    handled: int
    failed: int

    @property
    def done(self) -> int:
        return self.handled + self.failed


def meter_flow_id(meter_id: str) -> str:
    return f"meter-{meter_id}"


class MeterController:
    def __init__(self, server_address: str, cache_dir: str = ".dex-blob-cache") -> None:
        self.flow = MeterReadingFlow(ConsumptionService(), LeakDetectionService())
        self.cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
        registry = Registry([self.flow], allow_async_handlers=True)
        self.worker = AsyncWorker(
            registry, self.cache,
            WorkerOptions(server_address=server_address,
                          pull=PullWorkerOptions(max_concurrent_tasks=64)),
        )
        self.client = AsyncClient(registry, self.cache, ClientOptions(server_address=server_address))
        self._worker_task: asyncio.Task[None] | None = None

    async def start(self) -> None:
        self._worker_task = asyncio.create_task(self.worker.start())
        await self.worker.wait_pull_registered(timeout=30)

    async def stop(self) -> None:
        await self.worker.close()
        if self._worker_task is not None:
            await self._worker_task
        await self.client.close()
        self.cache.close()

    async def accept_reading(self, reading: Reading) -> None:
        """Hand one gateway reading to its meter's Flow. Safe to call again for the same reading.

        Quiet meter: no run is open, so the start carries the reading. Busy meter:
        the reading is queued through an RPC. If the run closes while we call,
        the RPC is rejected and we start a new run instead."""
        flow_id = meter_flow_id(reading.meter_id)
        key = str(reading.sequence)
        rpc_options = RPCInvokeOptions(load_attribute_map_instances=(ACCEPTED_SEQUENCES.load(key),))
        start_options = (
            StartFlowOptions(
                request_id=f"reading-{reading.meter_id}-{reading.sequence}",
                ignore_already_started=True,
                id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING,
            )
            .with_attribute(RECEIVED, 1)
            .with_attribute(ACCEPTED_SEQUENCES, key, True)
        )
        for attempt in range(MAX_INGEST_ATTEMPTS):
            try:
                await self.client.invoke_rpc(
                    self.flow.accept_reading, flow_id, reading, options=rpc_options
                )
                return  # queued, or recognised as a repeat
            except (FlowNotActiveOrNotFoundError, FlowNotFoundError):
                try:
                    await self.client.start_flow(self.flow, flow_id, reading, start_options)
                    return
                except FlowAlreadyStartedError:
                    continue  # another reading started the run first; queue behind it
            except (FlowClosingError, RpcLockConflictError):
                await asyncio.sleep(BACKOFF_SECONDS * (attempt + 1))
        raise RuntimeError(f"reading {reading} could not be accepted; gateway should resend")

    async def get_progress(self, meter_id: str) -> MeterProgress | None:
        """Counts of the current (or last retained) burst; None if the meter never had a run."""
        try:
            values = await self.client.get_attributes(
                meter_flow_id(meter_id), RECEIVED, HANDLED, FAILED
            )
        except FlowNotFoundError:
            return None
        return MeterProgress(
            values.get(RECEIVED, 0), values.get(HANDLED, 0), values.get(FAILED, 0)
        )

    async def wait_until_done(self, meter_id: str, timeout: float) -> None:
        await self.client.wait_for_flow(meter_flow_id(meter_id), timedelta(seconds=timeout))


async def demo(server_address: str) -> None:
    controller = MeterController(server_address)
    await controller.start()
    try:
        burst = [Reading("m-1001", seq, 1.5) for seq in range(1, 51)]
        # The gateway may repeat a reading after a network error: send 7 twice.
        await asyncio.gather(*(controller.accept_reading(r) for r in burst[:1]))
        for reading in burst[1:]:
            await controller.accept_reading(reading)
        await controller.accept_reading(burst[6])
        print("in flight:", await controller.get_progress("m-1001"))
        await controller.wait_until_done("m-1001", 60)
        print("finished: ", await controller.get_progress("m-1001"))
        # A later reading after the run closed starts a fresh run.
        await controller.accept_reading(Reading("m-1001", 51, 2.0))
        await controller.wait_until_done("m-1001", 60)
        print("next burst:", await controller.get_progress("m-1001"))
    finally:
        await controller.stop()


if __name__ == "__main__":
    asyncio.run(demo(sys.argv[1] if len(sys.argv) > 1 else "127.0.0.1:28931"))
