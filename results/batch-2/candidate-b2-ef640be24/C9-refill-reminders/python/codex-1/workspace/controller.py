"""Minimal CLI controller and pull worker for prescription reminders."""
import argparse
import hashlib
import json
import threading
import time

from dex import (BlobCacheConfig, Client, ClientOptions, FlowAlreadyStartedError,
                 IdReusePolicy, Registry, RpcLockConflictError, StartFlowOptions,
                 Worker, WorkerOptions, open_blob_cache)
from reminder_flow import Prescription, PrescriptionReminder, STATUS, COUNT, UNREADABLE

FLOW = PrescriptionReminder()


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument('--server', default='127.0.0.1:8801')
    sub = parser.add_subparsers(dest='command', required=True)
    sub.add_parser('worker')
    start = sub.add_parser('start')
    start.add_argument('prescription_id')
    start.add_argument('phone')
    start.add_argument('chosen_time')
    for name in ('refill', 'stop', 'state'):
        p = sub.add_parser(name)
        p.add_argument('prescription_id')
    args = parser.parse_args()
    registry = Registry([FLOW])
    cache = open_blob_cache(BlobCacheConfig('.dex-blob-cache', 1 << 28))
    if args.command == 'worker':
        worker = Worker(registry, cache, WorkerOptions(server_address=args.server,
                        flow_definition_paths=['definitions/prescription-reminder.json']))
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
            cache.close()
        return
    client = Client(registry, cache, ClientOptions(server_address=args.server))
    flow_id = 'prescription-' + args.prescription_id
    try:
        if args.command == 'start':
            data = Prescription(args.prescription_id, args.phone, args.chosen_time)
            request_id = hashlib.sha256(json.dumps([args.prescription_id, args.phone, args.chosen_time], ensure_ascii=False, separators=(',', ':')).encode()).hexdigest()
            options = StartFlowOptions(request_id=request_id,
                                       ignore_already_started=True,
                                       id_reuse_policy=IdReusePolicy.DISALLOW)
            try:
                run_id = client.start_flow(FLOW, flow_id, data, options)
            except FlowAlreadyStartedError as exc:
                raise SystemExit('Prescription already has a different start request') from exc
            print(json.dumps({'flow_id': flow_id, 'run_id': run_id}))
        elif args.command == 'state':
            values = client.get_attributes(flow_id, STATUS, COUNT, UNREADABLE)
            print(json.dumps({'status': values.get(STATUS), 'reminders_sent': values.get(COUNT, 0),
                              'chosen_time_unreadable': values.get(UNREADABLE)}))
        else:
            reason = 'refilled' if args.command == 'refill' else 'stop'
            for attempt in range(20):
                try:
                    result = client.invoke_rpc(FLOW.end_reminders, flow_id, reason)
                    print(json.dumps({'ended_by': result}))
                    break
                except RpcLockConflictError:
                    if attempt == 19:
                        raise
                    time.sleep(0.1)
    finally:
        client.close()
        cache.close()

if __name__ == '__main__':
    main()
