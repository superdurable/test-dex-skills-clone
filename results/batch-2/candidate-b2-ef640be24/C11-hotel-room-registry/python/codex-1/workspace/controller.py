"""Minimal application boundary and runnable demonstration."""
import asyncio
import hashlib
import json
import os
from dataclasses import asdict
from datetime import timedelta

from dex import (AsyncClient, AsyncWorker, AttributeMatch, BlobCacheConfig,
                 ClientOptions, FlowAlreadyStartedError, FlowConfig, IdReusePolicy,
                 PullWorkerOptions, Registry, RpcLockConflictError, StartFlowOptions,
                 WaitForAttributeOptions, WorkerOptions, open_blob_cache)
from room_flow import (ATTRIBUTES, CLEANED, HOTEL, KEY_CARD, NOTES, NUMBER, RATE,
                       REVISION, STATUS, VALID_STATUSES, ChangeResult, ChangeRoom,
                       RoomDetails, RoomFlow)

class RoomConflict(Exception):
    pass

class TryAgain(Exception):
    pass

def room_id(hotel: str, number: str) -> str:
    # Length-prefixed JSON avoids collisions between arbitrary hotel/room strings.
    encoded = json.dumps([hotel, number], ensure_ascii=False, separators=(",", ":"))
    return "room-" + hashlib.sha256(encoded.encode()).hexdigest()

class RoomController:
    def __init__(self, client: AsyncClient, flow: RoomFlow, store: str = "rooms"):
        self.client, self.flow, self.store = client, flow, store

    async def register(self, details: RoomDetails) -> dict:
        if not details.hotel_code or not details.room_number or not details.rate_class or details.status not in VALID_STATUSES:
            raise ValueError("hotel, room, rate class and valid status are required")
        flow_id = room_id(details.hotel_code, details.room_number)
        request = json.dumps(asdict(details), ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        request_id = hashlib.sha256(request.encode()).hexdigest()
        options = StartFlowOptions(request_id=request_id, ignore_already_started=True,
            id_reuse_policy=IdReusePolicy.DISALLOW,
            config_override=FlowConfig(attribute_store_names=[self.store] if self.store else []))
        for attr, value in ((HOTEL, details.hotel_code), (NUMBER, details.room_number),
                            (STATUS, details.status), (RATE, details.rate_class),
                            (NOTES, details.housekeeping_notes), (CLEANED, details.last_cleaned),
                            (REVISION, 1)):
            options = options.with_attribute(attr, value)
        try:
            await self.client.start_flow(self.flow, flow_id, details, options)
        except FlowAlreadyStartedError as error:
            raise RoomConflict("room already registered with different details") from error
        return await self.read(details.hotel_code, details.room_number)

    async def read(self, hotel: str, number: str) -> dict:
        values = await self.client.get_attributes(room_id(hotel, number), *ATTRIBUTES)
        return {a.name: values.get(a) for a in ATTRIBUTES}

    async def change(self, hotel: str, number: str, change: ChangeRoom) -> ChangeResult:
        try:
            result = await self.client.invoke_rpc(self.flow.change_room, room_id(hotel, number), change)
        except RpcLockConflictError as error:
            raise TryAgain("room is being changed; refresh and try again") from error
        if not result.applied:
            raise TryAgain("room changed since it was read; refresh and try again")
        return result

    async def wait_for_change(self, hotel: str, number: str, revision: int, timeout: timedelta = timedelta(seconds=30)) -> dict:
        await self.client.wait_for_attribute_match(room_id(hotel, number), REVISION,
            AttributeMatch.greater_than(revision), WaitForAttributeOptions(request_timeout=timeout))
        return await self.read(hotel, number)

async def main() -> None:
    address = os.environ.get("DEX_ADDRESS", "127.0.0.1:8801")
    cache = open_blob_cache(BlobCacheConfig(".dex-blob-cache", 1 << 28))
    flow = RoomFlow()
    registry = Registry([flow])
    client = AsyncClient(registry, cache, ClientOptions(server_address=address))
    worker = AsyncWorker(registry, cache, WorkerOptions(server_address=address, pull=PullWorkerOptions(max_concurrent_tasks=8)))
    task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        rooms = RoomController(client, flow, os.environ.get("DEX_ATTRIBUTE_STORE", "rooms"))
        initial = RoomDetails("DEMO", "101", "clean and vacant", "standard", "", "2026-11-24T12:00:00Z")
        print("registered:", await rooms.register(initial))
        print("duplicate:", await rooms.register(initial))
        snapshot = await rooms.read("DEMO", "101")
        try:
            await rooms.change("DEMO", "101", ChangeRoom(snapshot["revision"], "occupied", "standard", "", snapshot["last_cleaned"]))
        except TryAgain:
            snapshot = await rooms.read("DEMO", "101")
            await rooms.change("DEMO", "101", ChangeRoom(snapshot["revision"], "occupied", "standard", "", snapshot["last_cleaned"]))
        print("after change:", await rooms.wait_for_change("DEMO", "101", snapshot["revision"]))
    finally:
        await worker.close()
        await task
        await client.close()
        cache.close()

if __name__ == "__main__":
    asyncio.run(main())
