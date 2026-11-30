"""Minimal CLI controller and worker; start a Dex server before running."""
import argparse
import json
import threading
import time

from dex import (BlobCacheConfig, Client, ClientOptions, FlowAlreadyStartedError,
                 FlowClosingError, FlowNotActiveOrNotFoundError, IdReusePolicy,
                 Registry, RpcLockConflictError, StartFlowOptions, Worker,
                 WorkerOptions, open_blob_cache)
from purchase_order import Answer, DELIVERY, NOTE, OUTCOME, PurchaseOrder


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument('action', choices=('start', 'confirm', 'decline', 'cancel', 'state', 'worker'))
    parser.add_argument('order_id', nargs='?')
    parser.add_argument('--note', default='')
    parser.add_argument('--server', default='127.0.0.1:8801')
    args = parser.parse_args()
    if args.action != 'worker' and not args.order_id:
        parser.error('order_id is required')
    flow = PurchaseOrder()
    registry = Registry([flow])
    cache = open_blob_cache(BlobCacheConfig('.dex-blob-cache', 1 << 28))
    client = Client(registry, cache, ClientOptions(server_address=args.server))
    worker = None
    thread = None
    try:
        if args.action == 'worker':
            worker = Worker(registry, cache, WorkerOptions(server_address=args.server))
            thread = threading.Thread(target=worker.start)
            thread.start()
            worker.wait_pull_registered(timeout=30)
            print('Worker ready', flush=True)
            thread.join()
        elif args.action == 'start':
            try:
                run = client.start_flow(flow, args.order_id, None, StartFlowOptions(
                    request_id='start-' + args.order_id, ignore_already_started=True,
                    id_reuse_policy=IdReusePolicy.DISALLOW))
                print(json.dumps({'order_id': args.order_id, 'run_id': run}))
            except FlowAlreadyStartedError:
                raise SystemExit('Order ID is already in use')
        elif args.action == 'state':
            values = client.get_attributes(args.order_id, OUTCOME, NOTE, DELIVERY)
            print(json.dumps({'outcome': values.get(OUTCOME) or 'waiting',
                              'note': values.get(NOTE), 'delivery': values.get(DELIVERY)}))
        else:
            method = {'confirm': flow.confirm_order, 'decline': flow.decline_order,
                      'cancel': flow.cancel_order}[args.action]
            payload = None if args.action == 'cancel' else Answer(args.note)
            for attempt in range(10):
                try:
                    print(client.invoke_rpc(method, args.order_id, payload))
                    break
                except RpcLockConflictError:
                    if attempt == 9:
                        raise
                    time.sleep(0.1)
                except (FlowNotActiveOrNotFoundError, FlowClosingError):
                    values = client.get_attributes(args.order_id, OUTCOME)
                    print(values.get(OUTCOME) or 'waiting')
                    break
    finally:
        if worker is not None:
            worker.close()
        if thread is not None:
            thread.join()
        client.close()
        cache.close()

if __name__ == '__main__':
    try:
        main()
    except KeyboardInterrupt:
        pass
