from __future__ import annotations

import asyncio
import os
import uuid
from datetime import timedelta
from dex import (AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, IdReusePolicy,
                 PullWorkerOptions, Registry, RPCInvokeOptions, StartFlowOptions,
                 WorkerOptions, open_blob_cache)
from gym_flow import GymFlow, Member, CheckIn, PageRequest, MEMBERS, CHUNKS, chunk_key, partition


class GymController:
    def __init__(self, client: AsyncClient, flow: GymFlow):
        self.client, self.flow = client, flow

    async def open(self, gym_id: str, request_id: str) -> str:
        return await self.client.start_flow(self.flow, gym_id, None, StartFlowOptions(
            request_id=request_id, id_reuse_policy=IdReusePolicy.DISALLOW))

    async def save_member(self, gym_id: str, member: Member):
        key = partition(member.card)
        return await self.client.invoke_rpc(self.flow.save_member, gym_id, member,
            options=RPCInvokeOptions(lock_attribute_map_instances=(MEMBERS.lock(key),),
                                     load_attribute_map_instances=(MEMBERS.load(key),)))

    async def get_member(self, gym_id: str, card: str):
        key = partition(card)
        return await self.client.invoke_rpc(self.flow.get_member, gym_id, card,
            options=RPCInvokeOptions(load_attribute_map_instances=(MEMBERS.load(key),)))

    async def check_in(self, gym_id: str, card: str, time: str):
        return await self.client.invoke_rpc(self.flow.add_checkin, gym_id, CheckIn(card, time))

    async def log_head(self, gym_id: str):
        return await self.client.invoke_rpc(self.flow.get_log_head, gym_id)

    async def log_page(self, gym_id: str, token: int):
        keys = tuple(dict.fromkeys(('current', chunk_key(max(1, token - 99)), chunk_key(token)))) if token else ('current',)
        return await self.client.invoke_rpc(self.flow.get_log_page, gym_id, PageRequest(token),
            options=RPCInvokeOptions(load_attribute_map_instances=tuple(CHUNKS.load(k) for k in keys)))

    async def close(self, gym_id: str):
        await self.client.invoke_rpc(self.flow.close_gym, gym_id)


async def main():
    address = os.environ.get('DEX_ADDRESS', '127.0.0.1:8801')
    flow = GymFlow()
    registry = Registry([flow])
    cache = open_blob_cache(BlobCacheConfig('.dex-cache', 1 << 28))
    worker = AsyncWorker(registry, cache, WorkerOptions(server_address=address,
        pull=PullWorkerOptions(max_concurrent_tasks=16)))
    client = AsyncClient(registry, cache, ClientOptions(server_address=address))
    task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        api = GymController(client, flow)
        gym = 'demo-' + str(uuid.uuid4())
        await api.open(gym, gym)
        print('gym:', gym)
        print('save:', await api.save_member(gym, Member(' abc-12345 ', 'Alex', 'standard', '2025-01-01', True)))
        member = await api.get_member(gym, 'ABC-12345')
        print('lookup:', member)
        member.tier = 'premium'
        print('update:', await api.save_member(gym, member))
        print('check-in accepted:', await api.check_in(gym, 'abc-12345', '2026-11-24T12:00:00Z'))
        print('log head (asynchronously processed):', await api.log_head(gym))
        await api.close(gym)
        print('closed:', await client.wait_for_flow(gym, timedelta(seconds=30)))
        print('final page:', await api.log_page(gym, 1))
    finally:
        await worker.close()
        await task
        await client.close()
        cache.close()

if __name__ == '__main__':
    asyncio.run(main())
