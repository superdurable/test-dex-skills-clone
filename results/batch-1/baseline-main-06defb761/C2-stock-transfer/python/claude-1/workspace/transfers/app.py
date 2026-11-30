"""Composition: Registry, Worker, Client, controller. Run: python -m transfers.app"""

import asyncio
from contextlib import asynccontextmanager
from typing import AsyncIterator

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, Registry, WorkerOptions,
    open_blob_cache,
)

from transfers.controller import TransferController
from transfers.flow import TransferPolicy, TransferRequest, WarehouseTransferFlow
from transfers.warehouse import FixedWarehouseService, WarehouseService


@asynccontextmanager
async def running_transfers(
    server_address: str,
    warehouse: WarehouseService | None = None,
    policy: TransferPolicy | None = None,
    cache_dir: str = ".dex-blob-cache",
) -> AsyncIterator[TransferController]:
    flow = WarehouseTransferFlow(warehouse or FixedWarehouseService(), policy)
    cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
    registry = Registry([flow], allow_async_handlers=True)
    worker = AsyncWorker(registry, cache, WorkerOptions(server_address=server_address))
    client = AsyncClient(registry, cache, ClientOptions(server_address=server_address))
    worker_task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        yield TransferController(client, flow)
    finally:
        await worker.close()
        await worker_task
        await client.close()
        cache.close()


async def main() -> None:
    import sys

    address = sys.argv[1] if len(sys.argv) > 1 else "127.0.0.1:8801"
    async with running_transfers(address) as controller:
        await controller.start_transfer(TransferRequest("demo-1", "widget", "W1", "W2", 5, "demo"))
        for _ in range(30):
            state = await controller.get_transfer_state("demo-1")
            print(state)
            if state and state.status != "in_progress":
                break
            await asyncio.sleep(1)


if __name__ == "__main__":
    asyncio.run(main())
