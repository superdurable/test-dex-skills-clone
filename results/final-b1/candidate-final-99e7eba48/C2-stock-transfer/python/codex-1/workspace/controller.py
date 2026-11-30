import argparse
import json
import threading

from dex import (BlobCacheConfig, Client, ClientOptions, IdReusePolicy, Registry,
                 StartFlowOptions, Worker, WorkerOptions, open_blob_cache)
from transfer import DETAIL, STATUS, StockTransfer, Transfer


def main() -> None:
    parser = argparse.ArgumentParser(description="Start or inspect a stock transfer")
    parser.add_argument("action", choices=("worker", "start", "state"))
    parser.add_argument("transfer_id", nargs="?")
    parser.add_argument("--server", default="localhost:8801")
    parser.add_argument("--product")
    parser.add_argument("--source")
    parser.add_argument("--destination")
    parser.add_argument("--quantity", type=int)
    parser.add_argument("--note", default="")
    args = parser.parse_args()
    flow = StockTransfer()
    registry = Registry([flow])
    cache = open_blob_cache(BlobCacheConfig(".dex-cache", 1 << 28))
    client = Client(registry, cache, ClientOptions(server_address=args.server))
    worker = Worker(registry, cache, WorkerOptions(server_address=args.server))
    thread = threading.Thread(target=worker.start)
    thread.start()
    try:
        worker.wait_pull_registered(timeout=30)
        if args.action == "worker":
            print("Worker registered; press Ctrl-C to stop", flush=True)
            threading.Event().wait()
        elif args.action == "start":
            if not all((args.transfer_id, args.product, args.source, args.destination)) or args.quantity is None:
                parser.error("start requires --product, --source, --destination and --quantity")
            request = Transfer(args.product, args.source, args.destination, args.quantity, args.note)
            opts = StartFlowOptions(request_id=args.transfer_id, ignore_already_started=True,
                                    id_reuse_policy=IdReusePolicy.DISALLOW).with_attribute(STATUS, "in progress")
            run = client.start_flow(flow, args.transfer_id, request, opts)
            print(json.dumps({"transfer_id": args.transfer_id, "run_id": run}))
        else:
            if not args.transfer_id:
                parser.error("state requires a transfer ID")
            values = client.get_attributes(args.transfer_id, STATUS, DETAIL)
            print(json.dumps({"transfer_id": args.transfer_id, "status": values.get(STATUS), "detail": values.get(DETAIL)}))
    finally:
        worker.close()
        thread.join()
        client.close()
        cache.close()


if __name__ == "__main__":
    main()
