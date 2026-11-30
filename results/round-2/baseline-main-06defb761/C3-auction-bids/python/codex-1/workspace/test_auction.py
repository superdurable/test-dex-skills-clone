import asyncio
import os
import uuid
from datetime import timedelta
import auction
from dex import (AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, PullWorkerOptions,
                 Registry, WorkerOptions, open_blob_cache)
from auction import AuctionFlow
from controller import AuctionController

async def main():
    flow = AuctionFlow()
    registry = Registry([flow], allow_async_handlers=True)
    cache = open_blob_cache(BlobCacheConfig('.test-blob-cache', 1 << 28))
    address = os.environ.get('DEX_SERVER', '127.0.0.1:8801')
    worker = AsyncWorker(registry, cache, WorkerOptions(server_address=address,
                         pull=PullWorkerOptions(max_concurrent_tasks=32)))
    client = AsyncClient(registry, cache, ClientOptions(server_address=address))
    task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        api = AuctionController(client, flow)
        auction_id = 'test-' + uuid.uuid4().hex
        await api.start(auction_id, auction_id)
        assert not (await api.bid(auction_id, '', 100, 'invalid1')).accepted
        assert not (await api.bid(auction_id, 'x', 0, 'invalid2')).accepted
        results = await asyncio.wait_for(asyncio.gather(*(
            api.bid(auction_id, f'bidder-{i}', i + 1, f'bid-{i}') for i in range(120)
        )), 60)
        assert all(r.accepted for r in results)
        assert sorted(r.sequence for r in results) == list(range(1, 121))
        all_bids = []
        cursor = 0
        while True:
            page = await api.bids(auction_id, cursor)
            all_bids.extend(page.bids)
            if not page.next_before:
                break
            cursor = page.next_before
        assert [b.sequence for b in all_bids] == list(range(120, 0, -1))
        assert (await api.close(auction_id, 'done', 'close')).accepted
        state = await api.state(auction_id)
        assert state.ending == 'seller_closed' and state.closing_note == 'done'
        assert not (await api.bid(auction_id, 'late', 1, 'late')).accepted
        assert len((await api.bids(auction_id)).bids) == 50
        # A short window exercises the same durable Timer without waiting 30 days.
        auction.INACTIVITY = timedelta(seconds=3)
        idle_id = 'idle-' + uuid.uuid4().hex
        await api.start(idle_id, idle_id)
        await asyncio.sleep(2)
        assert (await api.bid(idle_id, 'active', 1, 'activity')).accepted
        await asyncio.sleep(2)
        assert (await api.state(idle_id)).status == 'open'
        await asyncio.wait_for(client.wait_for_flow(idle_id, timedelta(seconds=10)), 12)
        assert (await api.state(idle_id)).ending == 'unsold_inactivity'
        print('Concurrent bids, validation, pagination, closing, and inactivity reset passed')
    finally:
        await worker.close()
        await task
        await client.close()
        cache.close()

if __name__ == '__main__':
    asyncio.run(main())
