"""Minimal controller: start an order, read its state. Also runs the worker.

  python -m photo_shop.controller worker
  python -m photo_shop.controller submit ORDER.json
  python -m photo_shop.controller status ORDER_NUMBER
"""
import json
import os
import sys
import threading
from dataclasses import asdict
from datetime import timedelta

from dex import (
    BlobCacheConfig, Client, ClientOptions, Registry, StartFlowOptions, Worker,
    WorkerOptions, open_blob_cache, FlowTimeoutPolicy,
)

from .flow import (
    ORDER_STATUS, PACKING_SUMMARY, OrderRequest, Photo, PrintOrderFlow,
)

SERVER = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")
FLOW = PrintOrderFlow()
REGISTRY = Registry([FLOW])


def _cache():
    return open_blob_cache(BlobCacheConfig(os.environ.get("DEX_BLOB_CACHE", ".dex-blob-cache"), 1 << 28))


def flow_id(order_number: str) -> str:
    return f"print-order-{order_number}"


def parse_order(data: dict) -> OrderRequest:
    photos = [Photo(p["photo_id"], p["print_size"], p["paper_type"]) for p in data["photos"]]
    if not 1 <= len(photos) <= 200:
        raise ValueError("an order has 1 to 200 photos")
    return OrderRequest(str(data["order_number"]), photos)


class OrderController:
    def __init__(self, client: Client) -> None:
        self.client = client

    def submit(self, order: OrderRequest) -> str:
        # Request ID derived from the order number: a repeated submit is the same logical start.
        opts = StartFlowOptions(
            request_id=f"order-{order.order_number}",
            ignore_already_started=True,
            timeout=timedelta(hours=6),
            timeout_policy=FlowTimeoutPolicy.FAIL,
        ).with_attribute(ORDER_STATUS, "rendering")
        return self.client.start_flow(FLOW, flow_id(order.order_number), order, opts)

    def status(self, order_number: str) -> dict:
        vals = self.client.get_attributes(flow_id(order_number), ORDER_STATUS, PACKING_SUMMARY)
        out = {"order_number": order_number, "status": vals.get(ORDER_STATUS, "rendering")}
        summary = vals.get(PACKING_SUMMARY)
        if summary is not None:
            out["packing_summary"] = asdict(summary)
        return out


def main(argv: list[str]) -> None:
    cmd = argv[1]
    cache = _cache()
    if cmd == "worker":
        worker = Worker(REGISTRY, cache, WorkerOptions(server_address=SERVER))
        t = threading.Thread(target=worker.start)
        t.start()
        worker.wait_pull_registered(timeout=30)
        print("worker ready", flush=True)
        try:
            t.join()
        except KeyboardInterrupt:
            worker.close()
            t.join()
        return
    client = Client(REGISTRY, cache, ClientOptions(server_address=SERVER))
    ctl = OrderController(client)
    try:
        if cmd == "submit":
            with open(argv[2]) as f:
                order = parse_order(json.load(f))
            print(ctl.submit(order))
        elif cmd == "status":
            print(json.dumps(ctl.status(argv[2]), indent=2))
    finally:
        client.close()
        cache.close()


if __name__ == "__main__":
    main(sys.argv)
