"""Minimal controller: starts a PrintOrderFlow, reads its state. There are no user
actions beyond placing the order (the Flow has no RPCs)."""
import asyncio
from datetime import timedelta

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, Registry,
    StartFlowOptions, WorkerOptions, open_blob_cache,
)

from printshop.order_flow import ORDER_STATUS, PACKING_SUMMARY, PrintOrder, PrintOrderFlow
from printshop.render_service import PhotoSpec

SERVER = "127.0.0.1:18801"


async def read_order(client: AsyncClient, order_id: str):
    """Staff view: ('rendering'|'ready'|..., packing summary or None)."""
    values = await client.get_attributes(f"order-{order_id}", ORDER_STATUS, PACKING_SUMMARY)
    return values.get(ORDER_STATUS, "unknown"), values.get(PACKING_SUMMARY)


async def main() -> None:
    flow = PrintOrderFlow()
    cache = open_blob_cache(BlobCacheConfig(".dex-blob-cache", 1 << 28))
    registry = Registry([flow], allow_async_handlers=True)
    worker = AsyncWorker(registry, cache, WorkerOptions(server_address=SERVER))
    client = AsyncClient(registry, cache, ClientOptions(server_address=SERVER))
    task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        photos = [PhotoSpec(f"P{i}", "10x15", "glossy") for i in range(5)]
        order = PrintOrder("1001", photos)
        await client.start_flow(
            flow, "order-1001", order, StartFlowOptions(timeout=timedelta(hours=2)).with_attribute(ORDER_STATUS, "rendering")
        )
        print("after start:", (await read_order(client, "1001"))[0])
        await client.wait_for_flow("order-1001", timedelta(seconds=60))
        status, summary = await read_order(client, "1001")
        print("status:", status)
        print("summary:", summary)
    finally:
        await worker.close()
        await task
        await client.close()
        cache.close()


if __name__ == "__main__":
    asyncio.run(main())
