"""Minimal trusted application boundary; run `python controller.py` for a journey."""
import asyncio
import os
from datetime import timedelta
from uuid import uuid4
from dex import (AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, IdReusePolicy,
                 PullWorkerOptions, Registry, RPCInvokeOptions, StartFlowOptions,
                 WorkerOptions, open_blob_cache)
from gym import (CHUNKS, COUNT, MEMBERS, LogPage, CheckIn, GymFlow, Member, MemberWrite,
                 PAGE_SIZE, chunk_key, member_key)


class GymController:
    def __init__(self, client: AsyncClient, flow: GymFlow):
        self.client, self.flow = client, flow

    async def open(self, gym_id: str, request_id: str):
        return await self.client.start_flow(self.flow, gym_id, None, StartFlowOptions(
            request_id=request_id, ignore_already_started=True, id_reuse_policy=IdReusePolicy.DISALLOW))

    async def member(self, gym_id: str, card: str):
        key = member_key(card)
        result = (await self.client.get_attributes(gym_id, MEMBERS.instance(key))).get(MEMBERS.instance(key))
        if result is not None and member_key(result.card) != key:
            raise ValueError("card hash collision")
        return result

    async def put_member(self, gym_id: str, member: Member, expected_revision: int):
        key = member_key(member.card)
        return await self.client.invoke_rpc(self.flow.put_member, gym_id, MemberWrite(member, expected_revision),
            options=RPCInvokeOptions(lock_attribute_map_instances=(MEMBERS.lock(key),),
                                     load_attribute_map_instances=(MEMBERS.load(key),)))

    async def check_in(self, gym_id: str, card: str, time: str, request_id: str):
        return await self.client.invoke_rpc(self.flow.add_check_in, gym_id, CheckIn(card, time),
                                            options=RPCInvokeOptions(request_id=request_id))

    async def page(self, gym_id: str, token: str | None = None):
        end = int(token) if token is not None else (await self.client.get_attributes(gym_id, COUNT)).get(COUNT, 0)
        if end < 0 or (token is not None and str(end) != token):
            raise ValueError('invalid page token')
        start = max(0, end - PAGE_SIZE)
        keys = {chunk_key(i // PAGE_SIZE) for i in range(start, end)}
        values = await self.client.get_attributes(gym_id, COUNT, CHUNKS.instance('current'),
            *(CHUNKS.instance(k) for k in sorted(keys)))
        count = values.get(COUNT, 0)
        if end > count:
            raise ValueError('invalid page token')
        entries = []
        for seq in range(start, end):
            index = seq // PAGE_SIZE
            key = 'current' if index == count // PAGE_SIZE else chunk_key(index)
            chunk = values.get(CHUNKS.instance(key))
            if chunk is None or seq % PAGE_SIZE >= len(chunk.entries):
                raise ValueError('missing log chunk')
            entries.append(chunk.entries[seq % PAGE_SIZE])
        return LogPage(list(reversed(entries)), str(start) if start else None, str(end))

    async def close(self, gym_id: str):
        return await self.client.invoke_rpc(self.flow.close_gym, gym_id)


async def main():
    address = os.environ.get('DEX_SERVER', '127.0.0.1:8801')
    flow = GymFlow()
    registry = Registry([flow], allow_async_handlers=True)
    cache = open_blob_cache(BlobCacheConfig('.dex-blob-cache', 1 << 28))
    worker = AsyncWorker(registry, cache, WorkerOptions(server_address=address, pull=PullWorkerOptions(max_concurrent_tasks=16)))
    client = AsyncClient(registry, cache, ClientOptions(server_address=address))
    task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        gym = GymController(client, flow)
        gym_id = 'gym-demo-' + uuid4().hex
        print('gym:', gym_id, 'run:', await gym.open(gym_id, gym_id))
        print('created:', await gym.put_member(gym_id, Member(' abc-12345 ', 'Alex', 'standard', '2025-01-01', False), 0))
        member = await gym.member(gym_id, 'ABC-12345')
        print('lookup:', member)
        print('updated:', await gym.put_member(gym_id, Member(member.card, member.name, member.tier, member.waiver_signed, True), member.revision))
        print('check-in accepted:', await gym.check_in(gym_id, member.card, '2026-01-01T12:00:00Z', uuid4().hex))
        print('closing:', await gym.close(gym_id))
        print('completion:', await client.wait_for_flow(gym_id, timeout=timedelta(seconds=30)))
        print('log:', await gym.page(gym_id))
    finally:
        await worker.close()
        await task
        await client.close()
        cache.close()

if __name__ == '__main__':
    asyncio.run(main())
