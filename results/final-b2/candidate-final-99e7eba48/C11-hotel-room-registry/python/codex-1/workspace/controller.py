import asyncio
import hashlib
import json
import os
from dataclasses import asdict
from datetime import timedelta
from dex import (AsyncClient, AsyncWorker, AttributeMatch, BlobCacheConfig, ClientOptions,
                 FlowAlreadyStartedError, FlowConfig, IdReusePolicy, PullWorkerOptions,
                 Registry, RpcLockConflictError, StartFlowOptions, WaitForAttributeOptions,
                 WorkerOptions, open_blob_cache)
from room_flow import (RoomFlow, RoomDetails, RoomChange, FIELDS, HOTEL, NUMBER, STATUS,
                       RATE, NOTES, CLEANED, KEYCARD, REVISION, REGISTRATION, STATUSES)

class RegistrationConflict(Exception):
    pass

class TryAgain(Exception):
    pass

def room_id(hotel: str, number: str) -> str:
    def encode(s: str) -> str:
        return s.encode('utf-8').hex()
    if not hotel or not number:
        raise ValueError('hotel code and room number are required')
    return 'room-' + encode(hotel) + '-' + encode(number)

def digest(details: RoomDetails) -> str:
    return hashlib.sha256(json.dumps(asdict(details), sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode()).hexdigest()

class Controller:
    def __init__(self, client: AsyncClient, flow: RoomFlow):
        self.client, self.flow = client, flow

    async def register(self, details: RoomDetails) -> dict:
        if details.status not in STATUSES or not details.rate_class:
            raise ValueError('invalid status or rate class')
        fid = room_id(details.hotel_code, details.room_number)
        fingerprint = digest(details)
        options = StartFlowOptions(request_id=fingerprint, ignore_already_started=True,
            id_reuse_policy=IdReusePolicy.DISALLOW,
            config_override=FlowConfig(attribute_store_names=([os.environ.get('DEX_ATTRIBUTE_STORE', 'rooms')] if os.environ.get('DEX_ATTRIBUTE_STORE', 'rooms') else [])))
        for attr, value in ((HOTEL, details.hotel_code), (NUMBER, details.room_number),
                            (STATUS, details.status), (RATE, details.rate_class),
                            (NOTES, details.housekeeping_notes), (CLEANED, details.last_cleaned),
                            (KEYCARD, 'pending'), (REVISION, 1), (REGISTRATION, fingerprint)):
            options = options.with_attribute(attr, value)
        try:
            await self.client.start_flow(self.flow, fid, details, options)
        except FlowAlreadyStartedError as exc:
            values = await self.client.get_attributes(fid, REGISTRATION)
            if values.get(REGISTRATION) != fingerprint:
                raise RegistrationConflict('Room already exists with different registration details') from exc
        return await self.read(details.hotel_code, details.room_number)

    async def read(self, hotel: str, number: str) -> dict:
        values = await self.client.get_attributes(room_id(hotel, number), *FIELDS)
        return {attr.name: values.get(attr) for attr in FIELDS}

    async def change(self, hotel: str, number: str, change: RoomChange, request_id: str):
        if not request_id:
            raise ValueError('A stable request ID is required')
        from dex import RPCInvokeOptions
        try:
            return await self.client.invoke_rpc(self.flow.change_room, room_id(hotel, number), change,
                                                options=RPCInvokeOptions(request_id=request_id))
        except RpcLockConflictError as exc:
            raise TryAgain('Room is being changed; refresh and try again') from exc

    async def wait_for_change(self, hotel: str, number: str, revision: int, timeout_seconds: int = 60) -> dict:
        fid = room_id(hotel, number)
        await self.client.wait_for_attribute_match(fid, REVISION, AttributeMatch.greater_than(revision),
            WaitForAttributeOptions(request_timeout=timedelta(seconds=timeout_seconds)))
        return await self.read(hotel, number)

async def main():
    address = os.environ.get('DEX_ADDRESS', '127.0.0.1:8801')
    flow = RoomFlow()
    registry = Registry([flow], allow_async_handlers=True)
    cache = open_blob_cache(BlobCacheConfig('.dex-blob-cache', 1 << 28))
    worker = AsyncWorker(registry, cache, WorkerOptions(server_address=address, pull=PullWorkerOptions(max_concurrent_tasks=8)))
    client = AsyncClient(registry, cache, ClientOptions(server_address=address))
    task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        ctl = Controller(client, flow)
        details = RoomDetails('DEMO', '101', 'clean and vacant', 'standard', '', '')
        room = await ctl.register(details)
        print('registered:', room, flush=True)
        room = await ctl.read('DEMO', '101')
        result = await ctl.change('DEMO', '101', RoomChange(room['revision'], 'occupied', 'standard', '', ''), 'demo-check-in-1')
        print('change:', result, flush=True)
        print('current:', await ctl.read('DEMO', '101'), flush=True)
        print('Worker running; Ctrl-C to stop.', flush=True)
        await asyncio.Event().wait()
    finally:
        await worker.close()
        await task
        await client.close()
        cache.close()

if __name__ == '__main__':
    asyncio.run(main())
