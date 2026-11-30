"""Minimal CLI: run the worker, start a transfer, or read its state."""
import argparse
from dataclasses import asdict
import hashlib
import json
import threading

from dex import BlobCacheConfig, Client, ClientOptions, IdReusePolicy, Registry, StartFlowOptions, Worker, WorkerOptions, open_blob_cache
from transfer import DETAIL, REQUEST, STATUS, TransferRequest, WarehouseTransfer


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--server", default="127.0.0.1:8801")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("worker")
    start = commands.add_parser("start")
    start.add_argument("transfer_id")
    start.add_argument("source")
    start.add_argument("destination")
    start.add_argument("product")
    start.add_argument("quantity", type=int)
    start.add_argument("--note")
    status = commands.add_parser("status")
    status.add_argument("transfer_id")
    args = parser.parse_args()

    flow = WarehouseTransfer()
    registry = Registry([flow])
    cache = open_blob_cache(BlobCacheConfig(".dex/cache", 100_000_000))
    try:
        if args.command == "worker":
            worker = Worker(registry, cache, WorkerOptions(server_address=args.server))
            thread = threading.Thread(target=worker.start)
            thread.start()
            try:
                worker.wait_pull_registered(timeout=30)
                print("Worker registered", flush=True)
                thread.join()
            except KeyboardInterrupt:
                pass
            finally:
                worker.close()
                thread.join()
        else:
            client = Client(registry, cache, ClientOptions(server_address=args.server))
            try:
                if args.command == "start":
                    request = TransferRequest(args.source, args.destination, args.product, args.quantity, args.note)
                    payload = json.dumps(asdict(request), sort_keys=True, separators=(",", ":"), ensure_ascii=False)
                    request_id = hashlib.sha256(payload.encode("utf-8")).hexdigest()
                    run_id = client.start_flow(flow, args.transfer_id, request, StartFlowOptions(id_reuse_policy=IdReusePolicy.DISALLOW, request_id=request_id, ignore_already_started=True))
                    print(json.dumps({"transfer_id": args.transfer_id, "run_id": run_id}))
                else:
                    values = client.get_attributes(args.transfer_id, STATUS, DETAIL, REQUEST)
                    request = values.get(REQUEST)
                    print(json.dumps({"transfer_id": args.transfer_id, "status": values.get(STATUS, "in progress"), "detail": values.get(DETAIL), "request": asdict(request) if request else None}))
            finally:
                client.close()
    finally:
        cache.close()


if __name__ == "__main__":
    main()
