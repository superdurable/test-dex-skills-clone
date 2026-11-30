"""Minimal CLI controller and Worker for the visa application Flow."""
import argparse
import asyncio
import hashlib
import json
from datetime import timedelta

from dex import (AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions,
                 FlowTimeoutPolicy, IdReusePolicy, LongPollTimeoutError, PullWorkerOptions, Registry,
                 StartFlowOptions, WorkerOptions, open_blob_cache)
from visa_flow import (APPLICATION, CASE, STATUS, CHECK, PICKUP, CHANGES,
                       Application, VisaApplicationFlow)


class Controller:
    def __init__(self, client: AsyncClient, flow: VisaApplicationFlow):
        self.client, self.flow = client, flow

    async def start(self, application: Application) -> str:
        if not application.application_number.strip() or not application.traveler.strip():
            raise ValueError('application number and traveler are required')
        payload = json.dumps(application.__dict__, sort_keys=True, separators=(',', ':'))
        request_id = hashlib.sha256(payload.encode()).hexdigest()
        options = StartFlowOptions(timeout=timedelta(days=14),
            timeout_policy=FlowTimeoutPolicy.HANDLER, id_reuse_policy=IdReusePolicy.DISALLOW,
            ignore_already_started=True, request_id=request_id).with_attribute(APPLICATION, application)
        return await self.client.start_flow(self.flow, application.application_number, application, options)

    async def choose_pickup(self, number: str, slot: str) -> bool:
        return await self.client.invoke_rpc(self.flow.choose_pickup, number, slot)

    async def state(self, number: str) -> dict:
        values = await self.client.get_attributes(number, APPLICATION, CASE, STATUS, CHECK, PICKUP)
        app = values.get(APPLICATION)
        return {'application': app.__dict__ if app else None, 'case_number': values.get(CASE),
                'status': values.get(STATUS), 'check_status': values.get(CHECK),
                'pickup_slot': values.get(PICKUP)}

    async def watch(self, number: str, token: str = '') -> None:
        print(json.dumps(await self.state(number)), flush=True)
        while True:
            try:
                message = await self.client.read_stream(number, CHANGES, token, timedelta(seconds=60))
            except LongPollTimeoutError:
                continue
            token = message.resume_token
            print(json.dumps({'check_status': message.value, 'resume_token': token}), flush=True)


async def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument('--server', default='127.0.0.1:8801')
    commands = parser.add_subparsers(dest='command', required=True)
    commands.add_parser('worker')
    start = commands.add_parser('start')
    start.add_argument('number'); start.add_argument('traveler'); start.add_argument('documents', nargs='*')
    for name in ('state', 'watch'):
        sub = commands.add_parser(name); sub.add_argument('number')
        if name == 'watch': sub.add_argument('--token', default='')
    pickup = commands.add_parser('pickup'); pickup.add_argument('number'); pickup.add_argument('slot')
    args = parser.parse_args()
    flow = VisaApplicationFlow()
    registry = Registry([flow], allow_async_handlers=True)
    cache = open_blob_cache(BlobCacheConfig('.dex-blob-cache', 1 << 30))
    client = AsyncClient(registry, cache, ClientOptions(server_address=args.server))
    worker = None
    task = None
    try:
        controller = Controller(client, flow)
        if args.command == 'worker':
            worker = AsyncWorker(registry, cache, WorkerOptions(server_address=args.server,
                pull=PullWorkerOptions(max_concurrent_tasks=16), flow_definition_paths=['definitions/visa.json']))
            task = asyncio.create_task(worker.start())
            await worker.wait_pull_registered(timeout=30)
            print('Worker registered', flush=True)
            await task
        elif args.command == 'start':
            print(await controller.start(Application(args.number, args.traveler, args.documents)))
        elif args.command == 'pickup':
            print(await controller.choose_pickup(args.number, args.slot))
        elif args.command == 'state':
            print(json.dumps(await controller.state(args.number)))
        else:
            await controller.watch(args.number, args.token)
    finally:
        if worker is not None:
            await worker.close()
            if task is not None: await task
        await client.close()
        cache.close()


if __name__ == '__main__':
    asyncio.run(main())
