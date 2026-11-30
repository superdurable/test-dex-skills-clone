"""Minimal controller: starts an order, and reads its status and packing summary.

Usage: python -m print_shop.controller [server_address]
"""
import asyncio
import sys
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, Registry,
    StartFlowOptions, WorkerOptions, open_blob_cache,
)

from print_shop.print_order_flow import (
    ORDER_STATUS, PACKING_SUMMARY, PackingSummary, PrintOrder, PrintOrderFlow,
)
from print_shop.render_service import PhotoSpec

FLOW = PrintOrderFlow()


@dataclass(frozen=True)
class OrderView:
    status: str  # "rendering" | "ready" | "failed"
    packing_summary: PackingSummary | None  # only once ready


async def start_order(client: AsyncClient, order: PrintOrder) -> None:
    # The order ID is the stable Flow ID, so a repeated submission cannot start a second run.
    await client.start_flow(FLOW, f"print-order-{order.order_id}", order, StartFlowOptions())


async def read_order(client: AsyncClient, order_id: str) -> OrderView:
    values = await client.get_attributes(f"print-order-{order_id}", ORDER_STATUS, PACKING_SUMMARY)
    return OrderView(values.get(ORDER_STATUS, "rendering"), values.get(PACKING_SUMMARY))


async def main(server_address: str) -> None:
    cache = open_blob_cache(BlobCacheConfig(".dex-blob-cache", 1 << 28))
    registry = Registry([FLOW], allow_async_handlers=True)
    worker = AsyncWorker(registry, cache, WorkerOptions(server_address=server_address))
    client = AsyncClient(registry, cache, ClientOptions(server_address=server_address))
    worker_task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        order = PrintOrder(
            "demo-1",
            [PhotoSpec(f"photo-{i}", "10x15", "glossy" if i % 2 else "matte") for i in range(5)],
        )
        await start_order(client, order)
        await client.wait_for_flow(f"print-order-{order.order_id}", timedelta(seconds=60))
        print(await read_order(client, order.order_id))
    finally:
        await worker.close()
        await worker_task
        await client.close()
        cache.close()


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1] if len(sys.argv) > 1 else "127.0.0.1:8801"))
