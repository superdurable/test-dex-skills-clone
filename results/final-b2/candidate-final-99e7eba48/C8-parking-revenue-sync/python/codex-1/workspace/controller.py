"""Command-line controller and worker for the parking agreement."""
import argparse
import json
import threading
from dataclasses import asdict

from dex import (BlobCacheConfig, Client, ClientOptions, IdReusePolicy, Registry,
                 RPCInvokeOptions, StartFlowOptions, Worker, WorkerOptions, open_blob_cache)
from parking_flow import Agreement, ParkingAgreement, Record, STATE


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument('--server', default='127.0.0.1:8801')
    sub = parser.add_subparsers(dest='action', required=True)
    sub.add_parser('worker')
    start = sub.add_parser('start')
    start.add_argument('id')
    start.add_argument('count', type=int)
    start.add_argument('request_id')
    for action in ('now', 'skip-next', 'state'):
        p = sub.add_parser(action)
        p.add_argument('id')
        if action != 'state':
            p.add_argument('request_id')
    for action in ('retry', 'skip-failed'):
        p = sub.add_parser(action)
        p.add_argument('id')
        p.add_argument('number', type=int)
        p.add_argument('request_id')
    args = parser.parse_args()
    flow = ParkingAgreement()
    registry = Registry([flow])
    cache = open_blob_cache(BlobCacheConfig('.dex-cache', 1 << 28))
    if args.action == 'worker':
        worker = Worker(registry, cache, WorkerOptions(server_address=args.server, flow_definition_paths=['definitions/parking.json']))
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
    try:
        if args.action == 'start':
            if not 1 <= args.count <= 10000:
                parser.error('count must be between 1 and 10000')
            result = client.start_flow(flow, args.id, Agreement(args.count), StartFlowOptions(id_reuse_policy=IdReusePolicy.DISALLOW, request_id=args.request_id))
        elif args.action == 'state':
            values = client.get_attributes(args.id, STATE)
            state = values.get(STATE)
            result = asdict(state) if state else None
        elif args.action in ('now', 'skip-next'):
            result = client.invoke_rpc(flow.request_next_export, args.id, 'export' if args.action == 'now' else 'skip', options=RPCInvokeOptions(request_id=args.request_id))
        else:
            decision = Record(args.number, '', 0, 'retry' if args.action == 'retry' else 'skip')
            result = client.invoke_rpc(flow.resolve_failed_export, args.id, decision, options=RPCInvokeOptions(request_id=args.request_id))
        print(json.dumps(result, default=str))
    finally:
        client.close()
        cache.close()


if __name__ == '__main__':
    main()
