"""Minimal command line controller. Run `worker` in a separate terminal."""
import argparse
import asyncio
import json
from dataclasses import asdict
from dex import StartFlowOptions, IdReusePolicy, StopFlowOptions
from app import Application, Visit, Wiring, APP, STATUS, STOPPED, VISIT, OUTCOME, application_id, visit_id, visit_options

async def main():
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest='command', required=True)
    sub.add_parser('worker')
    p = sub.add_parser('start'); p.add_argument('number'); p.add_argument('applicant'); p.add_argument('animal'); p.add_argument('visit')
    p = sub.add_parser('start-visit'); p.add_argument('number')
    for name in ('withdraw', 'approve', 'decline', 'state', 'visit-state', 'stop-visit'):
        p = sub.add_parser(name); p.add_argument('number')
    args = parser.parse_args(); w = Wiring()
    try:
        if args.command == 'worker':
            worker = w.worker(); task = asyncio.create_task(worker.start())
            try:
                await worker.wait_pull_registered(timeout=30)
                print('Worker ready', flush=True)
                await task
            finally:
                await worker.close()
        elif args.command == 'start':
            item = Application(args.number, args.applicant, args.animal, args.visit)
            run = await w.client.start_flow(w.application, application_id(args.number), item,
                StartFlowOptions(id_reuse_policy=IdReusePolicy.DISALLOW, request_id='application:'+args.number))
            print(run)
        elif args.command == 'start-visit':
            print(await w.client.start_flow(w.visit, visit_id(args.number), Visit(args.number), visit_options(args.number)))
        elif args.command == 'withdraw': print(await w.client.invoke_rpc(w.application.withdraw_application, application_id(args.number)))
        elif args.command in ('approve','decline'):
            print(await w.client.invoke_rpc(w.application.decide_application, application_id(args.number), args.command == 'approve'))
        elif args.command == 'stop-visit': await w.client.stop_flow(visit_id(args.number), StopFlowOptions(reason='Stopped by visit team'))
        elif args.command == 'state':
            values = await w.client.get_attributes(application_id(args.number), APP, STATUS, STOPPED)
            item = values.get(APP)
            print(json.dumps({'application': asdict(item) if item else None, 'status': values.get(STATUS), 'stopped_visit_number': values.get(STOPPED)}))
        elif args.command == 'visit-state':
            values = await w.client.get_attributes(visit_id(args.number), VISIT, OUTCOME)
            item = values.get(VISIT)
            print(json.dumps({'visit': asdict(item) if item else None, 'outcome': values.get(OUTCOME)}))
    finally:
        await w.client.close(); w.cache.close()

if __name__ == '__main__': asyncio.run(main())
