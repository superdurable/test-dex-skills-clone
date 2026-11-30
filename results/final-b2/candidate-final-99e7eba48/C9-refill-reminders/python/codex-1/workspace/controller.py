"""Minimal CLI and Worker for prescription reminders."""
import argparse
import json
import threading
import time

from dex import (BlobCacheConfig, Client, ClientOptions, FlowNotActiveOrNotFoundError,
                 IdReusePolicy, Registry, RpcLockConflictError, StartFlowOptions,
                 Worker, WorkerOptions, open_blob_cache)
from reminder_flow import COUNT, STATUS, UNREADABLE, Prescription, PrescriptionReminders


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument('--server', default='127.0.0.1:8801')
    sub = parser.add_subparsers(dest='command', required=True)
    sub.add_parser('worker')
    start = sub.add_parser('start')
    start.add_argument('id')
    start.add_argument('phone')
    start.add_argument('first_reminder')
    start.add_argument('request_id')
    for name in ('refill', 'stop', 'state'):
        cmd = sub.add_parser(name)
        cmd.add_argument('id')
    args = parser.parse_args()
    flow = PrescriptionReminders()
    registry = Registry([flow])
    cache = open_blob_cache(BlobCacheConfig('.dex-blob-cache', 1 << 28))
    client = Client(registry, cache, ClientOptions(server_address=args.server))
    try:
        if args.command == 'worker':
            worker = Worker(registry, cache, WorkerOptions(server_address=args.server,
                            flow_definition_paths=('definitions/prescription-reminders.json',)))
            thread = threading.Thread(target=worker.start)
            thread.start()
            try:
                worker.wait_pull_registered(timeout=30)
                print('Worker registered', flush=True)
                thread.join()
            except KeyboardInterrupt:
                pass
            finally:
                worker.close()
                thread.join()
        elif args.command == 'start':
            run = client.start_flow(flow, args.id, Prescription(args.id, args.phone, args.first_reminder),
                    StartFlowOptions(request_id=args.request_id, ignore_already_started=True,
                                     id_reuse_policy=IdReusePolicy.DISALLOW))
            print(json.dumps({'flow_id': args.id, 'run_id': run}))
        elif args.command == 'state':
            values = client.get_attributes(args.id, STATUS, COUNT, UNREADABLE)
            print(json.dumps({'status': values.get(STATUS, 'starting'),
                              'reminders_sent': values.get(COUNT, 0),
                              'chosen_time_unreadable': values.get(UNREADABLE, False)}))
        else:
            method = flow.record_refill if args.command == 'refill' else flow.record_stop
            deadline = time.monotonic() + 30
            while True:
                try:
                    print(json.dumps({'status': client.invoke_rpc(method, args.id)}))
                    break
                except RpcLockConflictError:
                    if time.monotonic() >= deadline:
                        raise
                    time.sleep(0.1)
                except FlowNotActiveOrNotFoundError:
                    values = client.get_attributes(args.id, STATUS)
                    print(json.dumps({'status': values.get(STATUS, 'unknown')}))
                    break
    finally:
        client.close()
        cache.close()

if __name__ == '__main__':
    main()
