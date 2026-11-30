"""CLI controller and Worker for archive digitizations."""
import argparse
import asyncio
import json
import hashlib

from dex import (AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions,
                 FlowAlreadyStartedError, FlowNotActiveOrNotFoundError,
                 IdReusePolicy, PullWorkerOptions, Registry, RpcLockConflictError,
                 StartFlowOptions, WorkerOptions, open_blob_cache)
from archive_flow import (ArchiveDigitization, Digitization, TOTAL, CUSTOMER,
                          STOP, OCR_DONE, COLOR_DONE, OCR_EARLY, COLOR_EARLY)


async def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--server', default='127.0.0.1:8801')
    sub = parser.add_subparsers(dest='command', required=True)
    sub.add_parser('worker')
    start = sub.add_parser('start')
    start.add_argument('flow_id')
    start.add_argument('customer_id')
    start.add_argument('boxes', type=int, choices=range(1, 2001), metavar='BOXES')
    for name in ('stop', 'status'):
        cmd = sub.add_parser(name)
        cmd.add_argument('flow_id')
    args = parser.parse_args()
    flow = ArchiveDigitization()
    registry = Registry([flow])
    cache = open_blob_cache(BlobCacheConfig('.dex-blob-cache', 1 << 28))
    client = AsyncClient(registry, cache, ClientOptions(server_address=args.server))
    try:
        if args.command == 'worker':
            worker = AsyncWorker(registry, cache, WorkerOptions(server_address=args.server, pull=PullWorkerOptions(max_concurrent_tasks=16, reserved_rpc_tasks=2)))
            task = asyncio.create_task(worker.start())
            try:
                await worker.wait_pull_registered(timeout=30)
                print('Worker registered', flush=True)
                await task
            finally:
                await worker.close()
                await task
        elif args.command == 'start':
            if not args.customer_id.strip():
                parser.error('customer_id must not be empty')
            try:
                run_id = await client.start_flow(flow, args.flow_id, Digitization(args.customer_id, args.boxes), StartFlowOptions(request_id=hashlib.sha256(json.dumps([args.flow_id, args.customer_id, args.boxes], separators=(',', ':')).encode()).hexdigest(), ignore_already_started=True, id_reuse_policy=IdReusePolicy.DISALLOW))
            except FlowAlreadyStartedError as exc:
                raise SystemExit(f'Flow ID already used: {args.flow_id}') from exc
            print(json.dumps({'flow_id': args.flow_id, 'run_id': run_id}))
        elif args.command == 'stop':
            for attempt in range(10):
                try:
                    await client.invoke_rpc(flow.stop_digitization, args.flow_id)
                    print(json.dumps({'flow_id': args.flow_id, 'stop_requested': True}))
                    break
                except RpcLockConflictError:
                    if attempt == 9:
                        raise
                    await asyncio.sleep(0.1 * (attempt + 1))
                except FlowNotActiveOrNotFoundError as exc:
                    raise SystemExit('Flow is closed or was not found; inspect status.') from exc
        else:
            values = await client.get_attributes(args.flow_id, TOTAL, CUSTOMER, STOP, OCR_DONE, COLOR_DONE, OCR_EARLY, COLOR_EARLY)
            info = await client.describe_flow(args.flow_id)
            print(json.dumps({'flow_id': args.flow_id, 'run_id': info.run_id, 'flow_status': info.status.value, 'customer_id': values.get(CUSTOMER), 'total_boxes': values.get(TOTAL, 0), 'stop_requested': values.get(STOP, False), 'ocr': {'done': values.get(OCR_DONE, 0), 'stopped_early': values.get(OCR_EARLY, False)}, 'color': {'done': values.get(COLOR_DONE, 0), 'stopped_early': values.get(COLOR_EARLY, False)}}))
    finally:
        await client.close()
        cache.close()


if __name__ == '__main__':
    asyncio.run(main())
