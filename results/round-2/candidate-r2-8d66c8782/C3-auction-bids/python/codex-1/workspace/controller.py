"""Minimal async application boundary; run a worker alongside these calls."""
import asyncio
from dataclasses import dataclass
from dex import (AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, FlowStatus,
                 IdReusePolicy, PullWorkerOptions, Registry, RPCInvokeOptions,
                 StartFlowOptions, WorkerOptions, open_blob_cache)
from auction import AuctionFlow, AuctionState, Bid, BidPage, STATE

@dataclass(frozen=True)
class AuctionView:
    status: str
    closing_note: str
    recorded_bids: int

class AuctionController:
    def __init__(self, client: AsyncClient, flow: AuctionFlow):
        self.client, self.flow = client, flow

    async def start(self, lot_id: str, request_id: str) -> str:
        return await self.client.start_flow(self.flow, lot_id, None, StartFlowOptions(
            request_id=request_id, ignore_already_started=True,
            id_reuse_policy=IdReusePolicy.DISALLOW))

    async def bid(self, lot_id: str, bidder: str, amount_cents: int, request_id: str) -> str:
        return await self.client.invoke_rpc(self.flow.place_bid, lot_id, Bid(bidder, amount_cents),
                                            options=RPCInvokeOptions(request_id=request_id))

    async def close(self, lot_id: str, note: str, request_id: str) -> None:
        await self.client.invoke_rpc(self.flow.end_auction, lot_id, note,
                                     options=RPCInvokeOptions(request_id=request_id))

    async def bids(self, lot_id: str, before: int = 0) -> BidPage:
        return await self.client.invoke_rpc(self.flow.get_bid_page, lot_id, before)

    async def state(self, lot_id: str) -> AuctionView:
        info = await self.client.describe_flow(lot_id)
        values = await self.client.get_attributes(lot_id, STATE)
        state = values.get(STATE) or AuctionState()
        if info.status == FlowStatus.COMPLETED:
            status = 'ended_by_seller' if state.close_kind == 'seller' else 'ended_unsold_inactive'
        elif info.status == FlowStatus.RUNNING:
            status = 'open'
        else:
            status = info.status.value
        return AuctionView(status, state.closing_note, state.count)

class Application:
    def __init__(self, address: str = '127.0.0.1:8801'):
        self.flow = AuctionFlow()
        self.cache = open_blob_cache(BlobCacheConfig('.dex/blob-cache', 1 << 28))
        self.registry = Registry([self.flow])
        self.client = AsyncClient(self.registry, self.cache, ClientOptions(server_address=address))
        self.worker = AsyncWorker(self.registry, self.cache, WorkerOptions(
            server_address=address, pull=PullWorkerOptions(max_concurrent_tasks=32)))
        self.controller = AuctionController(self.client, self.flow)

    async def __aenter__(self):
        self.task = asyncio.create_task(self.worker.start())
        await self.worker.wait_pull_registered(timeout=30)
        return self.controller

    async def __aexit__(self, *args):
        await self.worker.close()
        await self.task
        await self.client.close()
        self.cache.close()
