"""Minimal programmatic controller for the auction prototype."""
from __future__ import annotations
import asyncio
from dex import (AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions,
                 IdReusePolicy, PullWorkerOptions, Registry, StartFlowOptions,
                 WorkerOptions, open_blob_cache)
from auction import AuctionFlow, Bid, CHUNKS, CURRENT, RETAIN, STATE, State, CHUNK_SIZE

class Controller:
    def __init__(self, address: str = '127.0.0.1:8803') -> None:
        self.flow = AuctionFlow()
        self.cache = open_blob_cache(BlobCacheConfig('.dex-blob-cache', 1 << 28))
        self.registry = Registry([self.flow], allow_async_handlers=True)
        self.client = AsyncClient(self.registry, self.cache, ClientOptions(server_address=address))
        self.worker = AsyncWorker(self.registry, self.cache, WorkerOptions(
            server_address=address, pull=PullWorkerOptions(max_concurrent_tasks=32)))
        self.task = None

    async def open(self) -> None:
        self.task = asyncio.create_task(self.worker.start())
        await self.worker.wait_pull_registered(timeout=30)

    async def close(self) -> None:
        await self.worker.close()
        if self.task:
            await self.task
        await self.client.close()
        self.cache.close()

    async def start(self, lot_id: str, request_id: str) -> str:
        return await self.client.start_flow(self.flow, lot_id, '', StartFlowOptions(
            request_id=request_id, id_reuse_policy=IdReusePolicy.DISALLOW))

    async def bid(self, lot_id: str, bidder: str, amount_cents: int):
        return await self.client.invoke_rpc(self.flow.place_bid, lot_id, Bid(bidder, amount_cents))

    async def end(self, lot_id: str, note: str) -> bool:
        return await self.client.invoke_rpc(self.flow.end_auction, lot_id, note)

    async def state(self, lot_id: str) -> State:
        values = await self.client.get_attributes(lot_id, STATE)
        return values.get(STATE) or State()

    async def bids(self, lot_id: str, before: int | None = None):
        state = await self.state(lot_id)
        newest = min(state.count, (before - 1) if before is not None else state.count)
        oldest = max(1, state.count - RETAIN + 1)
        if newest < oldest:
            return [], None
        lower = max(oldest, newest - CHUNK_SIZE + 1)
        keys = set()
        for sequence in range(lower, newest + 1):
            first = ((sequence - 1) // CHUNK_SIZE) * CHUNK_SIZE + 1
            keys.add(str(first) if first + CHUNK_SIZE - 1 <= state.count else CURRENT)
        instances = [CHUNKS.instance(key) for key in keys]
        values = await self.client.get_attributes(lot_id, *instances)
        records = []
        for instance in instances:
            chunk = values.get(instance)
            if chunk:
                records.extend(b for b in chunk.bids if lower <= b.sequence <= newest)
        records.sort(key=lambda b: b.sequence, reverse=True)
        return records, (lower if lower > oldest else None)
