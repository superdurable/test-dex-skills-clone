"""Gateway-facing controller and a small executable demonstration."""
import asyncio
import hashlib
import json
import os
from datetime import timedelta

from dex import (AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions,
                 FlowAlreadyStartedError, FlowClosingError,
                 FlowNotActiveOrNotFoundError, IdReusePolicy, PullWorkerOptions,
                 Registry, RPCInvokeOptions, StartFlowOptions, WorkerOptions,
                 open_blob_cache)

from meter_flow import DONE, MeterReadings, Reading


def flow_id(meter_id: str) -> str:
    return "meter-" + hashlib.sha256(meter_id.encode()).hexdigest()


def request_id(reading: Reading) -> str:
    # The gateway must reuse the same sequence for retransmission.
    data = json.dumps([reading.meter_id, reading.sequence], separators=(",", ":"))
    return hashlib.sha256(data.encode()).hexdigest()


class Controller:
    def __init__(self, client: AsyncClient, flow: MeterReadings) -> None:
        self.client, self.flow = client, flow

    async def submit(self, reading: Reading) -> str:
        if not reading.meter_id or reading.sequence < 0 or reading.volume < 0:
            raise ValueError("invalid reading")
        fid, rid = flow_id(reading.meter_id), request_id(reading)
        options = StartFlowOptions(request_id=rid, ignore_already_started=True,
                                   id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING)
        # A closed-run race rejects the publish. Retry the same reading as a
        # start, with the same request identity; do not acknowledge rejection.
        for _ in range(20):
            try:
                await self.client.start_flow(self.flow, fid, reading, options)
                return fid
            except FlowAlreadyStartedError:
                try:
                    await self.client.invoke_rpc(self.flow.submit_reading, fid, reading,
                        options=RPCInvokeOptions(request_id=rid))
                    return fid
                except (FlowNotActiveOrNotFoundError, FlowClosingError):
                    await asyncio.sleep(0.05)
            except FlowClosingError:
                await asyncio.sleep(0.05)
        raise TimeoutError("could not admit reading during flow closure; retry it")

    async def done(self, meter_id: str) -> int:
        values = await self.client.get_attributes(flow_id(meter_id), DONE)
        return values.get(DONE, 0)


async def main() -> None:
    address = os.environ.get("DEX_SERVER", "127.0.0.1:8801")
    flow = MeterReadings()
    registry = Registry([flow])
    cache = open_blob_cache(BlobCacheConfig(".dex-blob-cache", 1 << 28))
    client = AsyncClient(registry, cache, ClientOptions(server_address=address))
    worker = AsyncWorker(registry, cache, WorkerOptions(
        server_address=address, pull=PullWorkerOptions(max_concurrent_tasks=16)))
    task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        controller = Controller(client, flow)
        for sequence in range(1, 51):
            await controller.submit(Reading("example-meter", sequence, 1.0))
        await client.wait_for_flow(flow_id("example-meter"), timedelta(seconds=30))
        print("Readings completed in latest run:", await controller.done("example-meter"))
    finally:
        await worker.close()
        await task
        await client.close()
        cache.close()


if __name__ == "__main__":
    asyncio.run(main())
