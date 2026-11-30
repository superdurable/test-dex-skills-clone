"""Minimal command-line controller: start an order, or read its stored state."""
import argparse
import asyncio
from dataclasses import asdict
import hashlib
import json
from pathlib import Path

from dex import (AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, IdReusePolicy,
                 PullWorkerOptions, Registry, StartFlowOptions, WorkerOptions, open_blob_cache)
from photo_order import Order, Photo, PhotoOrder, STATUS, SUMMARY


def validate(order: Order) -> None:
    if not 1 <= len(order.photos) <= 200:
        raise ValueError('an order must contain 1 to 200 photos')
    for photo in order.photos:
        if not all(isinstance(x, str) and x.strip() for x in
                   (photo.photo_id, photo.print_size, photo.paper_type)):
            raise ValueError('each photo needs a nonempty photo_id, print_size, and paper_type')


class Controller:
    def __init__(self, client: AsyncClient, flow: PhotoOrder) -> None:
        self.client, self.flow = client, flow

    async def start_order(self, order_id: str, order: Order) -> str:
        if not order_id.strip():
            raise ValueError('order_id must not be empty')
        validate(order)
        payload = json.dumps(asdict(order), sort_keys=True, separators=(',', ':'))
        request_id = hashlib.sha256(payload.encode()).hexdigest()
        await self.client.start_flow(self.flow, order_id, order,
            StartFlowOptions(id_reuse_policy=IdReusePolicy.DISALLOW,
                             request_id=request_id, ignore_already_started=True)
                .with_attribute(STATUS, 'rendering'))
        return order_id

    async def read_order(self, order_id: str) -> dict:
        values = await self.client.get_attributes(order_id, STATUS, SUMMARY)
        summary = values.get(SUMMARY)
        return {'status': values.get(STATUS), 'packing_summary': asdict(summary) if summary else None}


async def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument('--server', default='127.0.0.1:8801')
    sub = parser.add_subparsers(dest='action', required=True)
    start = sub.add_parser('start')
    start.add_argument('order_id')
    start.add_argument('order_json', help='JSON file with a photos array')
    read = sub.add_parser('read')
    read.add_argument('order_id')
    sub.add_parser('worker')
    args = parser.parse_args()
    flow = PhotoOrder()
    registry = Registry([flow], allow_async_handlers=True)
    cache = open_blob_cache(BlobCacheConfig('.dex-blob-cache', 1 << 30))
    client = AsyncClient(registry, cache, ClientOptions(server_address=args.server))
    worker = None
    task = None
    try:
        if args.action == 'worker':
            worker = AsyncWorker(registry, cache, WorkerOptions(server_address=args.server,
                pull=PullWorkerOptions(max_concurrent_tasks=202, reserved_rpc_tasks=1)))
            task = asyncio.create_task(worker.start())
            await worker.wait_pull_registered(timeout=30)
            print('Worker registered', flush=True)
            await task
        else:
            controller = Controller(client, flow)
            if args.action == 'start':
                data = json.loads(Path(args.order_json).read_text())
                order = Order([Photo(**photo) for photo in data['photos']])
                print(await controller.start_order(args.order_id, order))
            else:
                print(json.dumps(await controller.read_order(args.order_id), indent=2))
    finally:
        if worker is not None:
            await worker.close()
            if task is not None:
                await task
        await client.close()
        cache.close()


if __name__ == '__main__':
    asyncio.run(main())
