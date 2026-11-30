"""Minimal CLI for the migration's start, progress, and completion actions."""
import argparse
import asyncio
import json
from dataclasses import asdict, is_dataclass
from datetime import timedelta

from dex import (AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, IdReusePolicy,
                 PullWorkerOptions, Registry, StartFlowOptions, WorkerOptions, open_blob_cache)
from migration import CatalogMigration, Migration, Result, READ, WRITTEN, IDENTITY


def encode(value):
    return asdict(value) if is_dataclass(value) else str(value)

async def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--server', default='127.0.0.1:8801')
    commands = parser.add_subparsers(dest='command', required=True)
    commands.add_parser('worker')
    start = commands.add_parser('start')
    start.add_argument('number')
    start.add_argument('branch')
    for name in ('status', 'wait'):
        cmd = commands.add_parser(name)
        cmd.add_argument('number')
    args = parser.parse_args()
    flow = CatalogMigration()
    registry = Registry([flow], allow_async_handlers=True)
    cache = open_blob_cache(BlobCacheConfig('.dex-blob-cache', 1 << 28))
    client = AsyncClient(registry, cache, ClientOptions(server_address=args.server))
    try:
        if args.command == 'worker':
            worker = AsyncWorker(registry, cache, WorkerOptions(server_address=args.server,
                pull=PullWorkerOptions(max_concurrent_tasks=8), flow_definition_paths=['definitions/catalog.json']))
            task = asyncio.create_task(worker.start())
            try:
                await worker.wait_pull_registered(timeout=30)
                print('Worker registered', flush=True)
                await task
            finally:
                await worker.close()
                await task
        else:
            flow_id = 'catalog-migration-' + args.number
            if args.command == 'start':
                if not args.number.strip() or not args.branch.strip():
                    raise ValueError('number and branch must be nonempty')
                run_id = await client.start_flow(flow, flow_id, Migration(args.number, args.branch),
                    StartFlowOptions(id_reuse_policy=IdReusePolicy.DISALLOW,
                                     request_id='start-' + args.number))
                print(json.dumps({'flow_id': flow_id, 'run_id': run_id}))
            elif args.command == 'status':
                values = await client.get_attributes(flow_id, IDENTITY, READ, WRITTEN)
                print(json.dumps({'migration': values.get(IDENTITY), 'read': values.get(READ, 0),
                                  'written': values.get(WRITTEN, 0)}, default=encode))
            else:
                result = await client.wait_for_flow(flow_id, timeout=timedelta(minutes=5))
                output = result.single_output(Result) if result.completions else None
                print(json.dumps({'status': result.status.value, 'output': output,
                                  'error': result.error_message}, default=encode))
    finally:
        await client.close()
        cache.close()

if __name__ == '__main__':
    asyncio.run(main())
