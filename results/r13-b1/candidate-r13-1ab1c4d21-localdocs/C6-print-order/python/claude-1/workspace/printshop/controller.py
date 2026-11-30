"""Minimal controller: start an order, read its state. Also runs the Worker."""
import asyncio
import os
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, PullWorkerOptions,
    Registry, StartFlowOptions, WorkerOptions, open_blob_cache,
)

from .flow import ORDER_STATUS, PACKING_SUMMARY, PackingSummary, Photo, PrintOrder, PrintOrderFlow

SERVER = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")


@dataclass(frozen=True)
class OrderState:
    status: str  # "rendering" | "ready" | "failed" | "unknown"
    packing_summary: PackingSummary | None


class PrintShop:
    def __init__(self, server_address: str = SERVER, cache_dir: str = ".dex-blob-cache"):
        self.flow = PrintOrderFlow()
        self.registry = Registry([self.flow], allow_async_handlers=True)
        self.cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
        self.worker = AsyncWorker(self.registry, self.cache, WorkerOptions(
            server_address=server_address, pull=PullWorkerOptions(max_concurrent_tasks=64)))
        self.client = AsyncClient(self.registry, self.cache, ClientOptions(server_address=server_address))
        self._task: asyncio.Task | None = None

    async def open(self) -> None:
        self._task = asyncio.create_task(self.worker.start())
        await self.worker.wait_pull_registered(timeout=30)

    async def close(self) -> None:
        await self.worker.close()
        if self._task:
            await self._task
        await self.client.close()
        self.cache.close()

    async def start_order(self, order_number: str, photos: list[Photo]) -> None:
        if not 1 <= len(photos) <= 200:
            raise ValueError("an order has 1 to 200 photos")
        # Flow ID = order number; request ID makes a repeated submit of the same order a no-op.
        await self.client.start_flow(
            self.flow, f"order-{order_number}", PrintOrder(order_number, photos),
            StartFlowOptions(request_id=f"start-{order_number}", ignore_already_started=True)
            .with_attribute(ORDER_STATUS, "rendering"))

    async def get_order(self, order_number: str) -> OrderState:
        v = await self.client.get_attributes(
            f"order-{order_number}", ORDER_STATUS, PACKING_SUMMARY)
        return OrderState(v.get(ORDER_STATUS, "") or "unknown", v.get(PACKING_SUMMARY))

    async def wait_until_done(self, order_number: str, timeout: timedelta = timedelta(minutes=70)):
        try:
            await self.client.wait_for_flow(f"order-{order_number}", timeout)
        except Exception:
            pass
        return await self.get_order(order_number)


async def _demo() -> None:
    import sys
    n = sys.argv[1] if len(sys.argv) > 1 else "ORD-1"
    shop = PrintShop()
    await shop.open()
    try:
        await shop.start_order(n, [Photo(f"P-{i}", "10x15", "glossy") for i in range(5)])
        print(await shop.get_order(n))
        print(await shop.wait_until_done(n))
    finally:
        await shop.close()


if __name__ == "__main__":
    asyncio.run(_demo())
