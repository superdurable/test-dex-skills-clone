"""Local worker and command-line controller for photo orders."""
import argparse
import asyncio
import json
from dataclasses import asdict
from pathlib import Path

from dex import (AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions,
                 FlowAlreadyStartedError, FlowNotFoundError, FlowStatus, IdReusePolicy,
                 PullWorkerOptions, Registry, StartFlowOptions, WorkerOptions,
                 open_blob_cache)
from order_flow import Order, Photo, PhotoOrderFlow, STATUS, SUMMARY


async def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument('--server', default='localhost:8801')
    commands = parser.add_subparsers(dest='command', required=True)
    commands.add_parser('worker')
    start = commands.add_parser('start')
    start.add_argument('file', help='JSON order file')
    read = commands.add_parser('read')
    read.add_argument('order_id')
    args = parser.parse_args()
    flow = PhotoOrderFlow()
    registry = Registry([flow], allow_async_handlers=True)
    cache = open_blob_cache(BlobCacheConfig('.dex-blob-cache', 1 << 30))
    client = AsyncClient(registry, cache, ClientOptions(server_address=args.server))
    try:
        if args.command == 'worker':
            worker = AsyncWorker(registry, cache, WorkerOptions(server_address=args.server,
                                 pull=PullWorkerOptions(max_concurrent_tasks=256)))
            task = asyncio.create_task(worker.start())
            try:
                await worker.wait_pull_registered(timeout=30)
                print('Worker ready', flush=True)
                await task
            finally:
                await worker.close()
                await task
        elif args.command == 'start':
            data = json.loads(Path(args.file).read_text())
            order = Order(data['order_id'], [Photo(**p) for p in data['photos']])
            if not order.order_id or not 1 <= len(order.photos) <= 200 or any(
                not p.photo_id or not p.print_size or not p.paper_type for p in order.photos
            ):
                raise ValueError('Order requires an ID and 1 to 200 complete photo lines')
            # A request ID identifies the entire logical request, including its contents.
            import hashlib
            canonical = json.dumps(asdict(order), sort_keys=True, separators=(',', ':'))
            request_id = hashlib.sha256(canonical.encode()).hexdigest()
            try:
                run_id = await client.start_flow(flow, order.order_id, order,
                    StartFlowOptions(request_id=request_id, ignore_already_started=True,
                                     id_reuse_policy=IdReusePolicy.DISALLOW))
            except FlowAlreadyStartedError as exc:
                raise SystemExit('Order ID already belongs to a different request') from exc
            print(json.dumps({'order_id': order.order_id, 'run_id': run_id}))
        else:
            try:
                values = await client.get_attributes(args.order_id, STATUS, SUMMARY)
                info = await client.describe_flow(args.order_id)
            except FlowNotFoundError as exc:
                raise SystemExit('Order not found') from exc
            summary = values.get(SUMMARY)
            status = values.get(STATUS) or 'starting'
            if info.status in (FlowStatus.FAILED, FlowStatus.CANCELED, FlowStatus.TERMINATED):
                status = 'failed'
            print(json.dumps({'order_id': args.order_id, 'status': status,
                              'flow_status': str(info.status),
                              'packing_summary': asdict(summary) if summary else None}))
    finally:
        await client.close()
        cache.close()


if __name__ == '__main__':
    asyncio.run(main())
