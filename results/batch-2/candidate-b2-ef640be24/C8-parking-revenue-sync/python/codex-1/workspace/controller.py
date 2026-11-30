"""Minimal CLI and Worker for the parking agreement. Run `worker` continuously."""
from __future__ import annotations

import argparse
import hashlib
import json
import threading

from dex import (BlobCacheConfig, Client, ClientOptions, IdReusePolicy, Registry,
                 StartFlowOptions, Worker, WorkerOptions, open_blob_cache)
from parking_flow import Agreement, ParkingAgreement, STATE


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--server", default="127.0.0.1:8801")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("worker")
    start = sub.add_parser("start")
    start.add_argument("agreement_id")
    start.add_argument("exports", type=int)
    for name in ("now", "skip-next", "state"):
        p = sub.add_parser(name)
        p.add_argument("agreement_id")
    for name in ("retry", "skip-failed"):
        p = sub.add_parser(name)
        p.add_argument("agreement_id")
        p.add_argument("number", type=int)
    args = parser.parse_args()
    flow = ParkingAgreement()
    registry = Registry([flow])
    cache = open_blob_cache(BlobCacheConfig(".dex-blob-cache", 1 << 28))
    if args.command == "worker":
        worker = Worker(registry, cache, WorkerOptions(server_address=args.server))
        thread = threading.Thread(target=worker.start)
        thread.start()
        try:
            worker.wait_pull_registered(timeout=30)
            print("Worker ready", flush=True)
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
        flow_id = args.agreement_id
        if args.command == "start":
            request_id = hashlib.sha256(f"{flow_id}\0{args.exports}".encode()).hexdigest()
            result = client.start_flow(flow, flow_id, Agreement(args.exports), StartFlowOptions(
                request_id=request_id, ignore_already_started=True, id_reuse_policy=IdReusePolicy.DISALLOW))
        elif args.command == "state":
            state = client.get_attributes(flow_id, STATE).get(STATE)
            from dataclasses import asdict
            result = asdict(state) if state is not None else None
        elif args.command == "now":
            result = client.invoke_rpc(flow.export_now, flow_id)
        elif args.command == "skip-next":
            result = client.invoke_rpc(flow.skip_next_export, flow_id)
        elif args.command == "retry":
            result = client.invoke_rpc(flow.retry_failed_export, flow_id, args.number)
        else:
            result = client.invoke_rpc(flow.skip_failed_export, flow_id, args.number)
        print(json.dumps(result))
    finally:
        client.close()
        cache.close()


if __name__ == "__main__":
    main()
