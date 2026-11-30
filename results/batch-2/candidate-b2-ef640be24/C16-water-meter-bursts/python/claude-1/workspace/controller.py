"""Minimal controller: starts the Worker and Client, and exposes every user action.

User actions:
  submit_reading(...)   the meter gateway hands over one reading (may repeat)
  get_progress(...)     operators read how many readings of a meter are done
  retry_blocked(...) / skip_blocked(...)   operator actions on a blocked reading

Run against `dexcli dev`:  python controller.py --server <address printed by dexcli dev>
"""

import argparse
import asyncio
import tempfile
import uuid
from datetime import timedelta

from dex import (
    AsyncClient,
    AsyncWorker,
    BlobCacheConfig,
    ClientOptions,
    FlowAlreadyStartedError,
    FlowClosingError,
    FlowNotActiveOrNotFoundError,
    FlowNotFoundError,
    IdReusePolicy,
    PullWorkerOptions,
    Registry,
    StartFlowOptions,
    WorkerOptions,
    open_blob_cache,
)

from meter_readings.flow import BurstResult, MeterProgress, MeterReadingsFlow, Reading
from meter_readings.services import FixedServices, LeakCheckResult

MAX_SUBMIT_ATTEMPTS = 8


def flow_id_for(meter_id: str) -> str:
    return f"meter-{meter_id}"


class Controller:
    def __init__(self, client: AsyncClient, flow: MeterReadingsFlow) -> None:
        self.client = client
        self.flow = flow

    async def submit_reading(self, meter_id: str, sequence: int, volume_liters: float) -> None:
        """Accept one reading. Publishes to the meter's open run, or starts a new run.

        The run closes itself once its queue is empty, so a reading can meet a
        missing, closed or closing run; each case falls through to a start, and
        losing a start race falls back to the RPC.
        """
        reading = Reading(meter_id, sequence, volume_liters)
        flow_id = flow_id_for(meter_id)
        for attempt in range(MAX_SUBMIT_ATTEMPTS):
            try:
                await self.client.invoke_rpc(self.flow.submit_reading, flow_id, reading)
                return
            except FlowClosingError:
                await asyncio.sleep(0.05 * (attempt + 1))
                continue
            except FlowNotActiveOrNotFoundError:
                pass
            try:
                await self.client.start_flow(
                    self.flow,
                    flow_id,
                    reading,
                    StartFlowOptions(
                        request_id=f"{meter_id}-{sequence}",
                        ignore_already_started=True,
                        id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING,
                    ),
                )
                return
            except FlowAlreadyStartedError:
                continue  # another reading started the run first: publish to it
        raise RuntimeError(f"reading {meter_id}/{sequence} not accepted; gateway must resend")

    async def get_progress(self, meter_id: str) -> MeterProgress | None:
        try:
            return await self.client.invoke_rpc(
                self.flow.get_meter_progress, flow_id_for(meter_id)
            )
        except FlowNotFoundError:
            return None

    async def retry_blocked(self, meter_id: str) -> None:
        await self.client.invoke_rpc(self.flow.retry_blocked_reading, flow_id_for(meter_id))

    async def skip_blocked(self, meter_id: str) -> None:
        await self.client.invoke_rpc(self.flow.skip_blocked_reading, flow_id_for(meter_id))

    async def wait_until_quiet(self, meter_id: str, timeout_seconds: float) -> BurstResult:
        result = await self.client.wait_for_flow(flow_id_for(meter_id), timedelta(seconds=timeout_seconds))
        return result.single_output(BurstResult)


class DemoServices(FixedServices):
    """Fixed answers; optionally one sequence fails until `heal()` is called."""

    def __init__(self, failing_sequence: int | None = None) -> None:
        self.failing_sequence = failing_sequence
        self.calls: list[str] = []

    def heal(self) -> None:
        self.failing_sequence = None

    async def add_consumption(self, reference: str, meter_id: str, volume_liters: float) -> None:
        self.calls.append(reference)
        if self.failing_sequence is not None and reference.endswith(f":{self.failing_sequence}"):
            raise RuntimeError("consumption service unavailable")

    async def check_leak(self, meter_id: str, volume_liters: float) -> LeakCheckResult:
        return await super().check_leak(meter_id, volume_liters)


async def run_demo(controller: Controller, services: DemoServices) -> None:
    meter = f"A{uuid.uuid4().hex[:6]}"  # fresh meter per demo run
    # A reconnecting meter sends a burst of 50 readings; some are resent.
    for sequence in range(1, 51):
        await controller.submit_reading(meter, sequence, 1.5)
    await controller.submit_reading(meter, 50, 1.5)  # gateway resend
    print("progress during burst:", await controller.get_progress(meter))
    print("burst result:", await controller.wait_until_quiet(meter, 60))

    # Quiet meter: nothing is running. A later reading starts a new run.
    await controller.submit_reading(meter, 51, 2.0)
    print("second burst:", await controller.wait_until_quiet(meter, 60))

    # A failing reading blocks the meter until an operator acts.
    services.failing_sequence = 52
    await controller.submit_reading(meter, 52, 2.0)
    await controller.submit_reading(meter, 53, 2.0)
    for _ in range(60):
        progress = await controller.get_progress(meter)
        if progress is not None and progress.status == "blocked":
            break
        await asyncio.sleep(1)
    print("blocked:", progress)
    services.heal()
    await controller.retry_blocked(meter)
    print("after retry:", await controller.wait_until_quiet(meter, 60))


async def main(server_address: str) -> None:
    services = DemoServices()
    flow = MeterReadingsFlow(services)
    registry = Registry([flow], allow_async_handlers=True)
    with tempfile.TemporaryDirectory() as cache_dir:
        cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 30))
        worker = AsyncWorker(
            registry,
            cache,
            WorkerOptions(
                server_address=server_address,
                pull=PullWorkerOptions(max_concurrent_tasks=64),
            ),
        )
        client = AsyncClient(registry, cache, ClientOptions(server_address=server_address))
        worker_task = asyncio.create_task(worker.start())
        try:
            await worker.wait_pull_registered(timeout=30)
            await run_demo(Controller(client, flow), services)
        finally:
            await worker.close()
            await worker_task
            await client.close()
            cache.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--server", required=True, help="Server address printed by dexcli dev")
    asyncio.run(main(parser.parse_args().server))
