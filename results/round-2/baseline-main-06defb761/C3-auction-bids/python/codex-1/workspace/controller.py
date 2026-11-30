import os

import asyncio
import random
from datetime import timedelta
from dex import (AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, FlowConfig,
                 FlowClosingError, FlowNotActiveOrNotFoundError, IdReusePolicy,
                 PullWorkerOptions, Registry, RPCInvokeOptions, RpcLockConflictError,
                 StartFlowOptions, WorkerOptions, open_blob_cache)
from auction import AuctionFlow, AuctionState, Bid, Decision, STATE

class AuctionController:
    def __init__(self, client: AsyncClient, flow: AuctionFlow):
        self.client, self.flow = client, flow

    async def start(self, auction_id: str, request_id: str) -> str:
        options = StartFlowOptions(request_id=request_id, ignore_already_started=True,
                                   id_reuse_policy=IdReusePolicy.DISALLOW,
                                   config_override=FlowConfig(history_window_events=10000))
        return await self.client.start_flow(self.flow, auction_id, None, options)

    async def _mutate(self, method, auction_id, value, request_id):
        # Lock conflicts are rejected before the handler runs; retry with the same
        # request ID. A service timeout remains an unknown outcome to the caller.
        delay = 0.005
        while True:
            try:
                return await self.client.invoke_rpc(method, auction_id, value,
                    options=RPCInvokeOptions(request_id=request_id))
            except RpcLockConflictError:
                await asyncio.sleep(random.uniform(delay / 2, delay))
                delay = min(delay * 2, 0.25)
            except (FlowNotActiveOrNotFoundError, FlowClosingError):
                state = await self.state(auction_id)
                if state.status == "ended":
                    return Decision(False, "The auction has ended.")
                raise

    async def bid(self, auction_id: str, bidder: str, amount_cents: int, request_id: str) -> Decision:
        return await self._mutate(self.flow.place_bid, auction_id, Bid(bidder, amount_cents), request_id)

    async def close(self, auction_id: str, note: str, request_id: str) -> Decision:
        return await self._mutate(self.flow.close_auction, auction_id, note, request_id)

    async def state(self, auction_id: str) -> AuctionState:
        values = await self.client.get_attributes(auction_id, STATE)
        return values.get(STATE) or AuctionState()

    async def bids(self, auction_id: str, before: int = 0):
        return await self.client.invoke_rpc(self.flow.get_bid_page, auction_id, before)

async def main():
    flow = AuctionFlow()
    registry = Registry([flow], allow_async_handlers=True)
    cache = open_blob_cache(BlobCacheConfig(".dex-blob-cache", 1 << 28))
    worker = AsyncWorker(registry, cache, WorkerOptions(server_address=os.environ.get("DEX_SERVER", "127.0.0.1:8801"),
                         pull=PullWorkerOptions(max_concurrent_tasks=32)))
    client = AsyncClient(registry, cache, ClientOptions(server_address=os.environ.get("DEX_SERVER", "127.0.0.1:8801")))
    task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        controller = AuctionController(client, flow)
        import uuid
        auction_id = "auction-" + uuid.uuid4().hex
        await controller.start(auction_id, "start-" + auction_id)
        print("Started", auction_id)
        print(await controller.bid(auction_id, "Ada", 1250, "bid-1"))
        print(await controller.bids(auction_id))
        print(await controller.close(auction_id, "Seller ended auction", "close-1"))
        print(await controller.state(auction_id))
    finally:
        await worker.close()
        await task
        await client.close()
        cache.close()

if __name__ == "__main__":
    asyncio.run(main())
