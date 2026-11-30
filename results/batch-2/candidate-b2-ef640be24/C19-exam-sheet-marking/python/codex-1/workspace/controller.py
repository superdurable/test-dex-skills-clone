"""Minimal command-line boundary; run `worker` alongside the other commands."""
import argparse
import asyncio
from dex import (AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions,
    FlowNotActiveOrNotFoundError, FlowClosingError, FlowAlreadyStartedError,
    FlowStatus, IdReusePolicy, PullWorkerOptions, Registry, RPCInvokeOptions, StartFlowOptions, WorkerOptions,
    open_blob_cache)
from marking import (ACTIVE, ADMITTED, GRADED, JOB_SESSION, SCORE, WAITING, Batch, GradingJob,
                     MarkingSession, Sheet, grading_id, session_id, LIMIT)

async def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--server', default='127.0.0.1:8801')
    commands = parser.add_subparsers(dest='command', required=True)
    commands.add_parser('worker')
    start = commands.add_parser('start'); start.add_argument('session'); start.add_argument('sheets', nargs='+')
    submit = commands.add_parser('submit'); submit.add_argument('session'); submit.add_argument('grading')
    status = commands.add_parser('status'); status.add_argument('session')
    job_view = commands.add_parser('job'); job_view.add_argument('grading')
    regrade = commands.add_parser('regrade'); regrade.add_argument('grading'); regrade.add_argument('request_id')
    args = parser.parse_args()
    job = GradingJob(); session = MarkingSession(job)
    registry = Registry([session, job], allow_async_handlers=True)
    cache = open_blob_cache(BlobCacheConfig('.dex-blob-cache', 1 << 28))
    client = AsyncClient(registry, cache, ClientOptions(server_address=args.server))
    session.grade.client = client
    try:
        if args.command == 'worker':
            worker = AsyncWorker(registry, cache, WorkerOptions(server_address=args.server,
                pull=PullWorkerOptions(max_concurrent_tasks=64)))
            task = asyncio.create_task(worker.start())
            try:
                await worker.wait_pull_registered(timeout=30)
                print('Worker ready', flush=True)
                await task
            finally:
                await worker.close()
                await task
        elif args.command == 'start':
            if not 1 <= len(args.sheets) <= LIMIT or len(set(args.sheets)) != len(args.sheets):
                raise ValueError('provide 1 to 2000 distinct grading numbers')
            options = StartFlowOptions(request_id='start-'+args.session,
                ignore_already_started=True, id_reuse_policy=IdReusePolicy.DISALLOW).with_attribute(WAITING, len(args.sheets))
            for number in args.sheets:
                options = options.with_attribute(ADMITTED, number, True)
            try:
                run = await client.start_flow(session, session_id(args.session), Batch([Sheet(x, args.session) for x in args.sheets]), options)
                print('started', session_id(args.session), run)
            except FlowAlreadyStartedError:
                print('session number already used')
        elif args.command == 'submit':
            try:
                print(await client.invoke_rpc(session.submit_sheet, session_id(args.session), Sheet(args.grading, args.session), options=RPCInvokeOptions(
                    lock_attribute_map_instances=(ADMITTED.lock(args.grading),),
                    load_attribute_map_instances=(ADMITTED.load(args.grading),))))
            except (FlowNotActiveOrNotFoundError, FlowClosingError):
                print('session ended or not found')
        elif args.command == 'status':
            values = await client.get_attributes(session_id(args.session), WAITING, ACTIVE, GRADED)
            print({'waiting': values.get(WAITING, 0), 'grading': values.get(ACTIVE, 0), 'graded': values.get(GRADED, 0)})
        elif args.command == 'job':
            values = await client.get_attributes(grading_id(args.grading), SCORE, JOB_SESSION)
            print({'score': values.get(SCORE), 'session': values.get(JOB_SESSION)})
        else:
            values = await client.get_attributes(grading_id(args.grading), JOB_SESSION)
            number = values.get(JOB_SESSION)
            if not number:
                raise ValueError('grading job has no recorded session')
            info = await client.describe_flow(session_id(number))
            if info.status is not FlowStatus.COMPLETED:
                print('regrade available after the session ends')
                return
            options = StartFlowOptions(request_id='regrade-'+args.request_id, ignore_already_started=True, id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING)
            try:
                run = await client.start_flow(job, grading_id(args.grading), Sheet(args.grading, number), options)
                print('regrading', grading_id(args.grading), run)
            except FlowAlreadyStartedError:
                print('grading job is already running')
    finally:
        await client.close()
        cache.close()

if __name__ == '__main__':
    asyncio.run(main())
