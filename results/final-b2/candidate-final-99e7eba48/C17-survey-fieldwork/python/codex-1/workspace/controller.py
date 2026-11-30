import argparse
import asyncio
import json
import hashlib
import os
from dataclasses import asdict, is_dataclass
from datetime import timedelta
from dex import (AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, FlowTimeoutPolicy,
                 IdReusePolicy, PullWorkerOptions, Registry, StartFlowOptions, WorkerOptions, open_blob_cache)
from fieldwork import FieldworkFlow, FieldworkRequest, OUTCOME, REQUEST
from study import StudyFlow, StudyRequest, REPORT, start_options

async def main():
    parser = argparse.ArgumentParser(description='Dex study controller')
    parser.add_argument('--server', default=os.getenv('DEX_SERVER', 'localhost:8801'))
    sub = parser.add_subparsers(dest='command', required=True)
    sub.add_parser('worker')
    p = sub.add_parser('start-study'); p.add_argument('number'); p.add_argument('kind', choices=['full', 'quick']); p.add_argument('questionnaire'); p.add_argument('panels', nargs='+')
    p = sub.add_parser('start-fieldwork'); p.add_argument('number'); p.add_argument('panel'); p.add_argument('questionnaire')
    p = sub.add_parser('retry-fieldwork'); p.add_argument('number'); p.add_argument('new_number')
    for name in ('finish-fieldwork', 'stop-fieldwork', 'read-fieldwork', 'read-study', 'status'):
        p = sub.add_parser(name); p.add_argument('number')
    args = parser.parse_args()
    fieldwork = FieldworkFlow()
    study = StudyFlow(None, fieldwork)
    registry = Registry([fieldwork, study], allow_async_handlers=True)
    cache = open_blob_cache(BlobCacheConfig('.dex-blob-cache', 1 << 28))
    client = AsyncClient(registry, cache, ClientOptions(server_address=args.server))
    study.launch.client = client
    study.observe.client = client
    try:
        if args.command == 'worker':
            worker = AsyncWorker(registry, cache, WorkerOptions(server_address=args.server, pull=PullWorkerOptions(max_concurrent_tasks=128)))
            task = asyncio.create_task(worker.start())
            try:
                await worker.wait_pull_registered(timeout=30)
                print('Worker registered', flush=True)
                await task
            finally:
                await worker.close()
                await task
        elif args.command == 'start-study':
            if not 2 <= len(args.panels) <= 500 or len(set(args.panels)) != len(args.panels):
                parser.error('studies require 2 to 500 distinct panels')
            req = StudyRequest(args.number, args.questionnaire, args.kind, args.panels)
            key = json.dumps(asdict(req), sort_keys=True, separators=(',', ':'))
            run = await client.start_flow(study, args.number, req, StartFlowOptions(id_reuse_policy=IdReusePolicy.DISALLOW, request_id=hashlib.sha256(key.encode()).hexdigest(), ignore_already_started=True))
            print(run)
        elif args.command == 'start-fieldwork':
            req = FieldworkRequest(args.number, args.panel, args.questionnaire)
            print(await client.start_flow(fieldwork, args.number, req, start_options(req)))
        elif args.command == 'retry-fieldwork':
            old = (await client.get_attributes(args.number, REQUEST)).get(REQUEST)
            if old is None:
                raise ValueError('fieldwork request not found')
            info = await client.describe_flow(args.number)
            if info.status.value in ('running', 'closing'):
                raise ValueError('fieldwork must be closed before retry')
            req = FieldworkRequest(args.new_number, old.panel, old.questionnaire)
            print(await client.start_flow(fieldwork, req.number, req, start_options(req)))
        elif args.command == 'finish-fieldwork':
            print(await client.invoke_rpc(fieldwork.finish_fieldwork, args.number))
        elif args.command == 'stop-fieldwork':
            await client.stop_flow(args.number)
            print('stopped')
        elif args.command == 'status':
            print(await client.describe_flow(args.number))
        else:
            attr = OUTCOME if args.command == 'read-fieldwork' else REPORT
            value = (await client.get_attributes(args.number, attr)).get(attr)
            print(json.dumps(asdict(value) if is_dataclass(value) else value, indent=2))
    finally:
        await client.close()
        cache.close()

if __name__ == '__main__':
    asyncio.run(main())
