"""Minimal command-line controller and worker for the catalog migration."""
import argparse
import asyncio
import hashlib
import json
from dataclasses import asdict

from dex import (AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions,
                 FlowAlreadyStartedError, IdReusePolicy, PullWorkerOptions, Registry,
                 StartFlowOptions, WorkerOptions, open_blob_cache)
from migration import CatalogMigration, MigrationRequest, READ, WRITTEN


def flow_id(number: str) -> str:
    return 'catalog-migration-' + hashlib.sha256(number.encode()).hexdigest()

async def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument('--server', default='127.0.0.1:8801')
    sub = parser.add_subparsers(dest='command', required=True)
    start = sub.add_parser('start')
    start.add_argument('number')
    start.add_argument('branch')
    status = sub.add_parser('status')
    status.add_argument('number')
    sub.add_parser('worker')
    args = parser.parse_args()
    flow = CatalogMigration()
    registry = Registry([flow], allow_async_handlers=True)
    cache = open_blob_cache(BlobCacheConfig('.dex-blob-cache', 1 << 28))
    client = AsyncClient(registry, cache, ClientOptions(server_address=args.server))
    try:
        if args.command == 'worker':
            worker = AsyncWorker(registry, cache, WorkerOptions(server_address=args.server, pull=PullWorkerOptions(max_concurrent_tasks=8)))
            task = asyncio.create_task(worker.start())
            try:
                await worker.wait_pull_registered(timeout=30)
                print('Worker registered', flush=True)
                await asyncio.shield(task)
            finally:
                await worker.close()
                await task
        elif args.command == 'start':
            request = MigrationRequest(args.number, args.branch)
            # Both facts identify the logical start; a changed branch conflicts.
            request_id = hashlib.sha256(json.dumps(asdict(request), sort_keys=True).encode()).hexdigest()
            try:
                run_id = await client.start_flow(flow, flow_id(args.number), request,
                    StartFlowOptions(request_id=request_id, ignore_already_started=True, id_reuse_policy=IdReusePolicy.DISALLOW))
            except FlowAlreadyStartedError as exc:
                raise SystemExit('Migration number already belongs to another request') from exc
            print(json.dumps({'flow_id': flow_id(args.number), 'run_id': run_id}))
        else:
            values = await client.get_attributes(flow_id(args.number), READ, WRITTEN)
            info = await client.describe_flow(flow_id(args.number))
            print(json.dumps({'status': str(info.status), 'read': values.get(READ, 0), 'written': values.get(WRITTEN, 0)}))
    finally:
        await client.close()
        cache.close()

if __name__ == '__main__':
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
