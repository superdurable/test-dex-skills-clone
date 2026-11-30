"""Gateway admission, operator progress, and a minimal CLI."""

import argparse
import asyncio
import json
import os
import signal
from dataclasses import asdict, dataclass, field

import grpc
import httpx
from dex import (
    AsyncClient,
    AsyncWorker,
    BlobCacheConfig,
    ClientOptions,
    DexServiceError,
    FlowAlreadyStartedError,
    FlowClosingError,
    FlowNotActiveOrNotFoundError,
    FlowNotFoundError,
    IdReusePolicy,
    PullWorkerOptions,
    Registry,
    RPCInvokeOptions,
    StartFlowOptions,
    WorkerOptions,
    open_blob_cache,
)

from meter_flow import COMPLETED, FIRST_SEQUENCE, MeterReadingsFlow, Reading, meter_flow_id


@dataclass
class AdmissionQueue:
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    callers: int = 0


@dataclass(frozen=True)
class Receipt:
    flow_id: str
    run_id: str


@dataclass(frozen=True)
class MeterProgress:
    flow_id: str
    run_id: str
    status: str
    completed: int


class MeterController:
    def __init__(self, client: AsyncClient, flow: MeterReadingsFlow) -> None:
        self.client = client
        self.flow = flow
        self._admissions: dict[str, AdmissionQueue] = {}

    async def submit(self, reading: Reading) -> Receipt:
        """Acknowledge only after Dex accepts the reading or confirms a replay."""
        reading.validate()
        flow_id = meter_flow_id(reading.meter_id)
        queue = self._admissions.get(flow_id)
        if queue is None:
            queue = self._admissions[flow_id] = AdmissionQueue()
        queue.callers += 1
        try:
            async with queue.lock:
                async with asyncio.timeout(60):
                    return await self._admit(flow_id, reading)
        finally:
            queue.callers -= 1
            if queue.callers == 0:
                del self._admissions[flow_id]

    async def _admit(self, flow_id: str, reading: Reading) -> Receipt:
        rpc_options = RPCInvokeOptions(request_id=f"enqueue:{reading.sequence}")
        start_options = (
            StartFlowOptions(
                id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING,
                request_id=f"start:{reading.sequence}",
                ignore_already_started=True,
            )
            .with_attribute(FIRST_SEQUENCE, reading.sequence)
            .with_attribute(COMPLETED, 0)
        )
        delay = 0.02
        while True:
            try:
                try:
                    # Trying the RPC first also lets Dex replay a retained
                    # successful enqueue if its reply was lost before close.
                    run_id = await self.client.invoke_rpc(
                        self.flow.enqueue_reading, flow_id, reading, options=rpc_options
                    )
                except (FlowNotActiveOrNotFoundError, FlowNotFoundError):
                    run_id = await self.client.start_flow(
                        self.flow, flow_id, reading, start_options
                    )
                return Receipt(flow_id, run_id)
            except (FlowAlreadyStartedError, FlowClosingError):
                # The run closed or a competing start won. Resolve again.
                pass
            except DexServiceError as error:
                if error.code not in (
                    grpc.StatusCode.UNAVAILABLE,
                    grpc.StatusCode.DEADLINE_EXCEEDED,
                    grpc.StatusCode.RESOURCE_EXHAUSTED,
                ):
                    raise
            await asyncio.sleep(delay)
            delay = min(delay * 2, 1.0)

    async def progress(self, meter_id: str) -> MeterProgress | None:
        """Read the current or latest retained run's committed progress."""
        flow_id = meter_flow_id(meter_id)
        try:
            async with asyncio.timeout(10):
                before = await self.client.describe_flow(flow_id)
                while True:
                    values = await self.client.get_attributes(flow_id, COMPLETED)
                    after = await self.client.describe_flow(flow_id)
                    if before.run_id == after.run_id and before.status == after.status:
                        return MeterProgress(
                            flow_id, after.run_id, after.status.value, values.get(COMPLETED, 0)
                        )
                    before = after
        except FlowNotFoundError:
            return None


async def run_worker(registry: Registry, cache, address: str, slots: int) -> None:
    worker = AsyncWorker(
        registry,
        cache,
        WorkerOptions(
            server_address=address,
            pull=PullWorkerOptions(max_concurrent_tasks=slots),
        ),
    )
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, lambda: asyncio.create_task(worker.stop()))

    worker_task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        print("Meter worker ready", flush=True)
        await worker_task
    finally:
        await worker.close()
        await worker_task


async def run(args: argparse.Namespace) -> None:
    services_url = os.environ.get("DEX_TEST_SERVICES_URL", "")
    if args.action == "worker" and not services_url:
        raise ValueError("DEX_TEST_SERVICES_URL is required to start the worker")
    async with httpx.AsyncClient(base_url=services_url, timeout=5.0, trust_env=False) as services:
        flow = MeterReadingsFlow(services)
        registry = Registry([flow], allow_async_handlers=True)
        cache = open_blob_cache(BlobCacheConfig(args.cache_dir, 64 << 20))
        try:
            if args.action == "worker":
                await run_worker(registry, cache, args.dex_address, args.slots)
                return
            client = AsyncClient(registry, cache, ClientOptions(server_address=args.dex_address))
            try:
                controller = MeterController(client, flow)
                if args.action == "submit":
                    result = await controller.submit(
                        Reading(args.meter_id, args.sequence, args.volume_liters)
                    )
                else:
                    result = await controller.progress(args.meter_id)
                print(json.dumps(asdict(result) if result is not None else None))
            finally:
                await client.close()
        finally:
            cache.close()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dex-address", default=os.environ.get("DEX_ADDRESS", "127.0.0.1:8801"))
    parser.add_argument("--cache-dir", default=".dex-cache")
    actions = parser.add_subparsers(dest="action", required=True)
    worker = actions.add_parser("worker", help="run the Dex worker")
    worker.add_argument("--slots", type=int, default=32)
    submit = actions.add_parser("submit", help="durably admit a reading")
    submit.add_argument("meter_id")
    submit.add_argument("sequence", type=int)
    submit.add_argument("volume_liters", type=float)
    progress = actions.add_parser("progress", help="read a meter's current or latest progress")
    progress.add_argument("meter_id")
    args = parser.parse_args()
    try:
        asyncio.run(run(args))
    except TimeoutError as error:
        message = str(error) or "Dex operation timed out"
        if args.action == "submit":
            message += ". Admission is unconfirmed. Retry the same reading."
        parser.exit(1, f"{message}\n")
    except (DexServiceError, ValueError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
