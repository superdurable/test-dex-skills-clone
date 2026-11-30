"""Run against a local Dex Server: python test_integration.py [host:port]."""
import asyncio
from datetime import timedelta
import sys
import uuid

from dex import (AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, PullWorkerOptions,
                 Registry, WorkerOptions, open_blob_cache)
from controller import Controller
from photo_order import Order, Photo, PhotoOrder


async def test(server: str) -> None:
    entered = set()
    counts = {}
    all_entered = asyncio.Event()
    release = asyncio.Event()

    async def render(key: str, photo: Photo) -> str:
        counts[key] = counts.get(key, 0) + 1
        entered.add(key)
        if len(entered) == 200:
            all_entered.set()
        await release.wait()
        if photo.photo_id == '0' and counts[key] == 1:
            raise RuntimeError('transient render failure')
        return 'result-' + photo.photo_id

    flow = PhotoOrder(render)
    registry = Registry([flow], allow_async_handlers=True)
    cache = open_blob_cache(BlobCacheConfig('.dex-blob-cache-test', 1 << 28))
    worker = AsyncWorker(registry, cache, WorkerOptions(server_address=server,
        pull=PullWorkerOptions(max_concurrent_tasks=202, reserved_rpc_tasks=1)))
    client = AsyncClient(registry, cache, ClientOptions(server_address=server))
    task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        controller = Controller(client, flow)
        order_id = 'test-' + uuid.uuid4().hex
        order = Order([Photo(str(i), '4x6', 'matte') for i in range(200)])
        await controller.start_order(order_id, order)
        await controller.start_order(order_id, order)
        await asyncio.wait_for(all_entered.wait(), 30)
        assert (await controller.read_order(order_id))['status'] == 'rendering'
        release.set()
        await client.wait_for_flow(order_id, timeout=timedelta(seconds=45))
        state = await controller.read_order(order_id)
        assert state['status'] == 'ready', state
        summary = state['packing_summary']
        assert summary['photo_count'] == 200
        assert [x['result'] for x in summary['photos']] == [f'result-{i}' for i in range(200)]
        assert counts[f'{order_id}:photo:0'] == 2
        assert all(count == 1 for key, count in counts.items() if key != f'{order_id}:photo:0')
        print('PASS: 200 simultaneous renders, one isolated retry, exact join, duplicate start, terminal read')
    finally:
        release.set()
        await worker.close()
        await task
        await client.close()
        cache.close()


if __name__ == '__main__':
    asyncio.run(test(sys.argv[1] if len(sys.argv) > 1 else '127.0.0.1:8801'))
