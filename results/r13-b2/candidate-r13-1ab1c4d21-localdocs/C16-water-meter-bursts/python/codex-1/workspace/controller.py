import argparse
import asyncio
import logging
import math
import os
import signal
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from hashlib import sha256

import grpc
from aiohttp import ClientSession, ClientTimeout, web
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
    RPCInvokeOptions,
    Registry,
    StartFlowOptions,
    WorkerOptions,
    open_blob_cache,
)

from meter_flow import COMPLETED_READINGS, FIRST_SEQUENCE, MeterReadings, Reading


LOGGER = logging.getLogger(__name__)
RETRYABLE = {
    grpc.StatusCode.DEADLINE_EXCEEDED,
    grpc.StatusCode.UNAVAILABLE,
    grpc.StatusCode.RESOURCE_EXHAUSTED,
}


def meter_flow_id(meter_id: str) -> str:
    return f"meter-{sha256(meter_id.encode()).hexdigest()}"


@dataclass
class AdmissionLane:
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    callers: int = 0


class MeterController:
    def __init__(self, client: AsyncClient, flow: MeterReadings):
        self.client = client
        self.flow = flow
        self.lanes: dict[str, AdmissionLane] = {}

    @asynccontextmanager
    async def admission_lane(self, meter_id: str):
        lane = self.lanes.setdefault(meter_id, AdmissionLane())
        lane.callers += 1
        try:
            async with lane.lock:
                yield
        finally:
            lane.callers -= 1
            if lane.callers == 0:
                del self.lanes[meter_id]

    async def submit(self, reading: Reading) -> dict:
        flow_id = meter_flow_id(reading.meter_id)
        rpc_options = RPCInvokeOptions(request_id=f"submit:{reading.sequence}")
        start_options = StartFlowOptions(
            id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING,
            request_id=f"start:{reading.sequence}",
            ignore_already_started=True,
        ).with_attribute(FIRST_SEQUENCE, reading.sequence)
        async with self.admission_lane(reading.meter_id):
            async with asyncio.timeout(45):
                run_id = await self.admit(flow_id, reading, start_options, rpc_options)
        return {"flow_id": flow_id, "run_id": run_id, "sequence": reading.sequence}

    async def admit(
        self,
        flow_id: str,
        reading: Reading,
        start_options: StartFlowOptions,
        rpc_options: RPCInvokeOptions,
    ) -> str:
        retry_delay = 0.02
        while True:
            try:
                try:
                    # A transactional replay can return its receipt even after close.
                    return await self.client.invoke_rpc(
                        self.flow.submit_reading, flow_id, reading, options=rpc_options
                    )
                except (FlowNotActiveOrNotFoundError, FlowNotFoundError):
                    return await self.client.start_flow(
                        self.flow, flow_id, reading, start_options
                    )
            except (FlowAlreadyStartedError, FlowClosingError):
                pass
            except DexServiceError as error:
                if error.code not in RETRYABLE:
                    raise
            await asyncio.sleep(retry_delay)
            retry_delay = min(retry_delay * 2, 0.5)

    async def state(self, meter_id: str) -> dict:
        flow_id = meter_flow_id(meter_id)
        async with asyncio.timeout(10):
            while True:
                before = await self.client.describe_flow(flow_id)
                values = await self.client.get_attributes(flow_id, COMPLETED_READINGS)
                after = await self.client.describe_flow(flow_id)
                if (before.run_id, before.status) == (after.run_id, after.status):
                    return {
                        "meter_id": meter_id,
                        "flow_id": flow_id,
                        "run_id": after.run_id,
                        "status": after.status.value,
                        "completed_readings": values.get(COMPLETED_READINGS, 0),
                    }


def parse_reading(body: object) -> Reading:
    if not isinstance(body, dict):
        raise ValueError("Expected a JSON reading object.")
    meter_id = body.get("meter_id")
    sequence = body.get("sequence")
    volume = body.get("volume_liters")
    if not isinstance(meter_id, str) or not meter_id:
        raise ValueError("meter_id must be a nonempty string.")
    meter_id.encode("utf-8")
    if type(sequence) is not int:
        raise ValueError("sequence must be an integer.")
    if type(volume) not in (int, float) or not math.isfinite(volume):
        raise ValueError("volume_liters must be a finite number.")
    return Reading(meter_id, sequence, volume)


def http_app(controller: MeterController) -> web.Application:
    app = web.Application()

    async def submit(request: web.Request) -> web.Response:
        try:
            reading = parse_reading(await request.json())
        except (ValueError, OverflowError) as error:
            return web.json_response({"error": str(error)}, status=400)
        try:
            return web.json_response(await controller.submit(reading), status=202)
        except (TimeoutError, DexServiceError):
            LOGGER.exception("Could not confirm admission for %s", reading.reference)
            return web.json_response(
                {"error": "Admission unconfirmed. Retry the same reading."}, status=503
            )

    async def state(request: web.Request) -> web.Response:
        try:
            return web.json_response(await controller.state(request.match_info["meter_id"]))
        except FlowNotFoundError:
            return web.json_response({"error": "No retained run for this meter."}, status=404)
        except (TimeoutError, DexServiceError):
            LOGGER.exception("Could not read meter state")
            return web.json_response({"error": "Meter state unavailable."}, status=503)

    app.router.add_post("/readings", submit)
    app.router.add_get("/meters/{meter_id}/state", state)
    return app


async def serve(args: argparse.Namespace) -> None:
    shutdown = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, shutdown.set)

    async with ClientSession(
        base_url=os.environ["DEX_TEST_SERVICES_URL"].rstrip("/") + "/",
        timeout=ClientTimeout(total=5),
    ) as services:
        flow = MeterReadings(services)
        registry = Registry([flow], allow_async_handlers=True)
        cache = open_blob_cache(BlobCacheConfig(args.cache_dir, 1 << 30))
        client = AsyncClient(registry, cache, ClientOptions(server_address=args.dex_address))
        worker = AsyncWorker(
            registry,
            cache,
            WorkerOptions(
                server_address=args.dex_address,
                pull=PullWorkerOptions(
                    max_concurrent_tasks=args.worker_slots, reserved_rpc_tasks=1
                ),
            ),
        )
        runner = web.AppRunner(http_app(MeterController(client, flow)))
        worker_task = asyncio.create_task(worker.start())
        stop_task = asyncio.create_task(shutdown.wait())
        ready_task = asyncio.create_task(worker.wait_pull_registered(timeout=30))
        try:
            await asyncio.wait(
                (ready_task, worker_task, stop_task), return_when=asyncio.FIRST_COMPLETED
            )
            if worker_task.done() or stop_task.done():
                return
            await ready_task
            await runner.setup()
            await web.TCPSite(runner, args.host, args.port).start()
            LOGGER.info("Controller listening on http://%s:%d", args.host, args.port)
            await asyncio.wait((worker_task, stop_task), return_when=asyncio.FIRST_COMPLETED)
        finally:
            try:
                await runner.cleanup()
                await worker.close()
                await worker_task
            finally:
                await client.close()
                cache.close()
                for task in (ready_task, stop_task):
                    task.cancel()
                await asyncio.gather(ready_task, stop_task, return_exceptions=True)


def main() -> None:
    parser = argparse.ArgumentParser(description="Run the meter controller and Dex Worker.")
    parser.add_argument("--dex-address", default=os.getenv("DEX_SERVER_ADDRESS", "127.0.0.1:8801"))
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8080)
    parser.add_argument("--worker-slots", type=int, default=16)
    parser.add_argument("--cache-dir", default=".dex/blob-cache")
    args = parser.parse_args()
    if args.worker_slots < 2:
        parser.error("--worker-slots must be at least 2")
    logging.basicConfig(level=logging.INFO)
    asyncio.run(serve(args))


if __name__ == "__main__":
    main()
