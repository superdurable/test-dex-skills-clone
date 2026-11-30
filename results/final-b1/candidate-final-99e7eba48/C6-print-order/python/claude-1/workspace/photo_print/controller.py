"""Minimal controller: starts an order, and reads its state for shop staff."""
import threading
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    BlobCacheConfig, Client, ClientOptions, IdReusePolicy, Registry, StartFlowOptions,
    Worker, WorkerOptions, open_blob_cache,
)

from .print_order_flow import (
    ORDER_STATUS, PACKING_SUMMARY, OrderPhoto, PackingSummary, PrintOrder, PrintOrderFlow,
)
from .render_service import RenderService


@dataclass(frozen=True)
class OrderState:
    status: str  # "rendering" | "ready" | "failed"
    packing_summary: PackingSummary | None  # only once ready


class PrintShopController:
    def __init__(self, server_address: str = "127.0.0.1:8801", cache_dir: str = ".dex-blob-cache") -> None:
        self._flow = PrintOrderFlow(RenderService())
        self._cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
        registry = Registry([self._flow])
        self._worker = Worker(registry, self._cache, WorkerOptions(server_address=server_address))
        self._client = Client(registry, self._cache, ClientOptions(server_address=server_address))
        self._thread = threading.Thread(target=self._worker.start, daemon=True)

    def open(self) -> None:
        self._thread.start()
        self._worker.wait_pull_registered(timeout=30)

    def close(self) -> None:
        self._worker.close()
        self._thread.join(timeout=30)
        self._client.close()
        self._cache.close()

    # Action: submit an order. Same order ID + same content is an idempotent retry.
    def submit_order(self, order: PrintOrder) -> str:
        options = StartFlowOptions(
            request_id=f"order-{order.order_id}-{hash_order(order)}",
            ignore_already_started=True,
            id_reuse_policy=IdReusePolicy.DISALLOW,
        )
        return self._client.start_flow(self._flow, f"print-order-{order.order_id}", order, options)

    # Read: still rendering or ready, plus the packing summary once ready.
    def get_order_state(self, order_id: str) -> OrderState:
        values = self._client.get_attributes(f"print-order-{order_id}", ORDER_STATUS, PACKING_SUMMARY)
        return OrderState(values.get(ORDER_STATUS, "rendering"), values.get(PACKING_SUMMARY))

    def wait_until_finished(self, order_id: str, timeout: timedelta = timedelta(seconds=60)) -> OrderState:
        self._client.wait_for_flow(f"print-order-{order_id}", timeout)
        return self.get_order_state(order_id)


def hash_order(order: PrintOrder) -> str:
    import hashlib, json
    body = json.dumps([[p.photo_id, p.print_size, p.paper_type] for p in order.photos])
    return hashlib.sha256(body.encode()).hexdigest()[:16]


if __name__ == "__main__":
    from uuid import uuid4
    controller = PrintShopController()
    controller.open()
    try:
        oid = f"demo-{uuid4().hex[:8]}"
        photos = [OrderPhoto(f"IMG-{n}", "10x15", "glossy") for n in range(5)]
        controller.submit_order(PrintOrder(oid, photos))
        print(controller.get_order_state(oid).status)
        print(controller.wait_until_finished(oid))
    finally:
        controller.close()
