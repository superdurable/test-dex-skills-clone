"""Command-line entry point for the local Dex worker and controller."""
import argparse
import asyncio
import hashlib
import json
from datetime import timedelta

from dex import (AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions,
                 FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError,
                 IdReusePolicy, PullWorkerOptions, Registry, RPCInvokeOptions,
                 StartFlowOptions, WorkerOptions, open_blob_cache)
from grading import GradeRequest, GradingFlow, SCORE
from session import COUNTS, Counts, MarkingSession, SessionRequest

class Dependencies:
    pass

def session_id(number: str) -> str:
    return 'session-' + number

def request_hash(value: object) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()

async def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--server', default='127.0.0.1:8801')
    commands = parser.add_subparsers(dest='command', required=True)
    commands.add_parser('worker')
    start = commands.add_parser('start')
    start.add_argument('session')
    start.add_argument('sheets', nargs='+', help='grading-number=sheet-id')
    submit = commands.add_parser('submit')
    submit.add_argument('session')
    submit.add_argument('grading_number')
    submit.add_argument('sheet')
    submit.add_argument('request_id', help='stable station request ID for retries')
    status = commands.add_parser('status')
    status.add_argument('session')
    grade = commands.add_parser('grade')
    grade.add_argument('grading_number')
    args = parser.parse_args()
    deps = Dependencies()
    deps.grading = GradingFlow(deps)
    deps.session = MarkingSession(deps)
    registry = Registry([deps.session, deps.grading], allow_async_handlers=True)
    cache = open_blob_cache(BlobCacheConfig('.dex-blob-cache', 1 << 28))
    client = AsyncClient(registry, cache, ClientOptions(server_address=args.server))
    deps.client = client
    try:
        if args.command == 'worker':
            worker = AsyncWorker(registry, cache, WorkerOptions(server_address=args.server, pull=PullWorkerOptions(max_concurrent_tasks=32)))
            task = asyncio.create_task(worker.start())
            try:
                await worker.wait_pull_registered(timeout=30)
                print('worker ready', flush=True)
                await task
            finally:
                await worker.close()
                if not task.done():
                    await task
        elif args.command == 'start':
            if len(args.sheets) > 2000:
                raise ValueError('initial batch may contain at most 2000 sheets')
            pairs = [entry.split('=', 1) for entry in args.sheets]
            if any(len(p) != 2 or not all(p) for p in pairs) or len({p[0] for p in pairs}) != len(pairs):
                raise ValueError('sheets must be distinct grading-number=sheet-id pairs')
            sid = session_id(args.session)
            sheets = [GradeRequest(sid, number, sheet) for number, sheet in pairs]
            opts = StartFlowOptions(id_reuse_policy=IdReusePolicy.DISALLOW,
                                    request_id=request_hash([args.session, args.sheets]),
                                    ignore_already_started=True).with_attribute(COUNTS, Counts(waiting=len(sheets)))
            try:
                run = await client.start_flow(deps.session, sid, SessionRequest(sheets), opts)
                print(json.dumps({'session_id': sid, 'run_id': run, 'result': 'accepted'}))
            except FlowAlreadyStartedError:
                print(json.dumps({'result': 'session number already used'}))
        elif args.command == 'submit':
            sid = session_id(args.session)
            payload = GradeRequest(sid, args.grading_number, args.sheet)
            try:
                result = await client.invoke_rpc(deps.session.submit_sheet, sid, payload,
                    options=RPCInvokeOptions(request_id=request_hash([args.request_id, args.session, args.grading_number, args.sheet])))
                print(json.dumps({'result': result}))
            except (FlowNotActiveOrNotFoundError, FlowClosingError):
                print(json.dumps({'result': 'session ended or not found'}))
        elif args.command == 'status':
            sid = session_id(args.session)
            info = await client.describe_flow(sid)
            values = await client.get_attributes(sid, COUNTS)
            counts = values.get(COUNTS) or Counts()
            print(json.dumps({'status': info.status.value, 'graded': counts.graded, 'grading': counts.grading, 'waiting': counts.waiting}))
        elif args.command == 'grade':
            values = await client.get_attributes('grade-' + args.grading_number, SCORE)
            info = await client.describe_flow('grade-' + args.grading_number)
            print(json.dumps({'status': info.status.value, 'score': values.get(SCORE)}))
    finally:
        await client.close()
        cache.close()

if __name__ == '__main__':
    asyncio.run(main())
