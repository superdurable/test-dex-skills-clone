from __future__ import annotations

import asyncio
import hashlib
import json
import os
from datetime import timedelta
from dex import (AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, FlowTimeoutPolicy,
                 IdReusePolicy, PullWorkerOptions, Registry, RPCInvokeOptions, StartFlowOptions,
                 WorkerOptions, open_blob_cache)
from visa import Application, VisaApplication, DATA, PHASE, CASE, CHECK, SLOT, PROGRESS

class Controller:
    def __init__(self, client: AsyncClient, flow: VisaApplication):
        self.client, self.flow = client, flow

    async def start(self, application: Application) -> str:
        if not application.application_number or not application.traveler or not application.documents:
            raise ValueError('Application number, traveler and documents are required')
        payload = json.dumps(application.__dict__, sort_keys=True, separators=(',', ':'))
        request_id = hashlib.sha256(payload.encode()).hexdigest()
        return await self.client.start_flow(self.flow, application.application_number, application,
            StartFlowOptions(timeout=timedelta(days=14), timeout_policy=FlowTimeoutPolicy.HANDLER,
                             id_reuse_policy=IdReusePolicy.DISALLOW, request_id=request_id,
                             ignore_already_started=True).with_attribute(DATA, application))

    async def choose_pickup(self, application_number: str, slot: str, request_id: str) -> bool:
        return await self.client.invoke_rpc(self.flow.choose_pickup, application_number, slot,
                                            options=RPCInvokeOptions(request_id=request_id))

    async def state(self, application_number: str):
        values = await self.client.get_attributes(application_number, DATA, PHASE, CASE, CHECK, SLOT)
        return {a.name: values.get(a) for a in (DATA, PHASE, CASE, CHECK, SLOT)}

    async def next_check_change(self, application_number: str, resume_token: str = ''):
        return await self.client.read_stream(application_number, PROGRESS, resume_token, timedelta(seconds=30))

async def main() -> None:
    flow = VisaApplication()
    registry = Registry([flow], allow_async_handlers=True)
    cache = open_blob_cache(BlobCacheConfig('.dex-blob-cache', 1 << 28))
    address = os.environ.get('DEX_SERVER_ADDRESS', '127.0.0.1:8801')
    worker = AsyncWorker(registry, cache, WorkerOptions(server_address=address, pull=PullWorkerOptions(max_concurrent_tasks=8)))
    client = AsyncClient(registry, cache, ClientOptions(server_address=address))
    task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        print('Worker ready; import Controller to start and interact with applications.', flush=True)
        await task
    finally:
        await worker.close()
        await client.close()
        cache.close()

if __name__ == '__main__':
    asyncio.run(main())
