import argparse
import asyncio
import hashlib
import logging
import math
import os
from dataclasses import dataclass, field
from typing import Any, AsyncIterator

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
    Registry,
    RPCInvokeOptions,
    StartFlowOptions,
    WorkerOptions,
    open_blob_cache,
)

from .flow import ADMITTED, COMPLETED, METER_ID, MeterReadings, Reading


LOG = logging.getLogger(__name__)
RETRYABLE = {
    grpc.StatusCode.UNAVAILABLE,
    grpc.StatusCode.DEADLINE_EXCEEDED,
    grpc.StatusCode.RESOURCE_EXHAUSTED,
}


def flow_id_for(meter_id: str) -> str:
    return "water-meter-" + hashlib.sha256(meter_id.encode("utf-8")).hexdigest()


@dataclass
class MeterAdmission:
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    users: int = 0


class Controller:
    def __init__(self, client: AsyncClient, flow: MeterReadings) -> None:
        self.client = client
        self.flow = flow
        self.admissions: dict[str, MeterAdmission] = {}

    async def submit(self, reading: Reading) -> None:
        flow_id = flow_id_for(reading.meter_id)
        admission = self.admissions.get(flow_id)
        if admission is None:
            admission = self.admissions[flow_id] = MeterAdmission()

        admission.users += 1
        try:
            async with admission.lock:
                async with asyncio.timeout(25):
                    await self._admit(flow_id, reading)
        finally:
            admission.users -= 1
            if admission.users == 0:
                del self.admissions[flow_id]

    async def _admit(self, flow_id: str, reading: Reading) -> None:
        sequence = str(reading.sequence)
        receipt = ADMITTED.instance(sequence)
        start = (
            StartFlowOptions(
                request_id=f"start:{sequence}",
                ignore_already_started=True,
                id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING,
            )
            .with_attribute(METER_ID, reading.meter_id)
            .with_attribute(ADMITTED, sequence, True)
        )
        enqueue = RPCInvokeOptions(
            request_id=f"enqueue:{sequence}",
            load_attribute_map_instances=(ADMITTED.load(sequence),),
        )

        delay = 0.025
        while True:
            try:
                # Recognize replays even just after the latest run has closed.
                try:
                    attributes = await self.client.get_attributes(flow_id, receipt)
                except FlowNotFoundError:
                    pass
                else:
                    if attributes.get(receipt, False):
                        return

                try:
                    await self.client.start_flow(self.flow, flow_id, reading, start)
                except FlowAlreadyStartedError:
                    await self.client.invoke_rpc(
                        self.flow.enqueue_reading, flow_id, reading, options=enqueue
                    )
                return
            except (FlowNotFoundError, FlowNotActiveOrNotFoundError, FlowClosingError):
                # The active run drained just before the enqueue could commit.
                pass
            except DexServiceError as error:
                if error.code not in RETRYABLE:
                    raise

            await asyncio.sleep(delay)
            delay = min(delay * 2, 0.5)

    async def progress(self, meter_id: str) -> dict[str, str | int | None]:
        flow_id = flow_id_for(meter_id)
        try:
            info = await self.client.describe_flow(flow_id)
            attributes = await self.client.get_attributes(
                flow_id, COMPLETED, run_id=info.run_id
            )
        except FlowNotFoundError:
            return {"meter_id": meter_id, "run_id": None, "status": "idle", "completed": 0}

        return {
            "meter_id": meter_id,
            "run_id": info.run_id,
            "status": info.status.name.lower(),
            "completed": attributes.get(COMPLETED, 0),
        }


def validate_meter_id(value: Any) -> str:
    if not isinstance(value, str) or not value:
        raise ValueError("meter_id must be a nonempty string")
    value.encode("utf-8")
    return value


def parse_reading(body: Any) -> Reading:
    if not isinstance(body, dict):
        raise ValueError("a reading must be a JSON object")
    meter_id = validate_meter_id(body.get("meter_id"))
    sequence = body.get("sequence")
    if type(sequence) is not int:
        raise ValueError("sequence must be an integer")
    volume = body.get("volume_liters")
    if type(volume) not in (int, float) or not math.isfinite(volume):
        raise ValueError("volume_liters must be a finite number")
    return Reading(meter_id, sequence, volume)


CONTROLLER = web.AppKey("controller", Controller)


def http_app(args: argparse.Namespace) -> web.Application:
    async def submit(request: web.Request) -> web.Response:
        try:
            reading = parse_reading(await request.json())
        except (ValueError, OverflowError) as error:
            return web.json_response({"error": str(error)}, status=400)

        try:
            await request.app[CONTROLLER].submit(reading)
        except (DexServiceError, TimeoutError):
            LOG.exception("Could not confirm admission for %s", reading.reference)
            return web.json_response(
                {"error": "Admission unconfirmed. Retry the same reading."},
                status=503,
                headers={"Retry-After": "1"},
            )
        return web.json_response({"accepted": True}, status=202)

    async def progress(request: web.Request) -> web.Response:
        try:
            meter_id = validate_meter_id(request.query.get("meter_id"))
        except ValueError as error:
            return web.json_response({"error": str(error)}, status=400)

        try:
            return web.json_response(await request.app[CONTROLLER].progress(meter_id))
        except DexServiceError:
            LOG.exception("Could not read progress for %s", meter_id)
            return web.json_response({"error": "Progress unavailable."}, status=503)

    app = web.Application()
    app.router.add_post("/readings", submit)
    app.router.add_get("/progress", progress)

    async def runtime(app: web.Application) -> AsyncIterator[None]:
        async with ClientSession(
            base_url=os.environ["DEX_TEST_SERVICES_URL"],
            timeout=ClientTimeout(total=10),
        ) as services:
            flow = MeterReadings(services)
            registry = Registry([flow], allow_async_handlers=True)
            cache = open_blob_cache(BlobCacheConfig(args.cache_dir, 1 << 28))
            client = AsyncClient(
                registry, cache, ClientOptions(server_address=args.dex_address)
            )
            worker = AsyncWorker(
                registry,
                cache,
                WorkerOptions(
                    server_address=args.dex_address,
                    pull=PullWorkerOptions(max_concurrent_tasks=32, reserved_rpc_tasks=8),
                ),
            )

            worker_task = asyncio.create_task(worker.start())
            try:
                await worker.wait_pull_registered(timeout=30)
                app[CONTROLLER] = Controller(client, flow)
                yield
            finally:
                try:
                    await worker.close()
                    await worker_task
                finally:
                    try:
                        await client.close()
                    finally:
                        cache.close()

    app.cleanup_ctx.append(runtime)
    return app


def main() -> None:
    parser = argparse.ArgumentParser(description="Run the water meter gateway controller.")
    parser.add_argument("--dex-address", default=os.getenv("DEX_ADDRESS", "127.0.0.1:8801"))
    parser.add_argument("--cache-dir", default=".dex-cache")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8080)
    args = parser.parse_args()

    logging.basicConfig(level=logging.INFO)
    web.run_app(http_app(args), host=args.host, port=args.port)


if __name__ == "__main__":
    main()
