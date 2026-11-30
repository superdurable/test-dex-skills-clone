"""Composition: Registry, Worker and Client around the two Flows."""
import asyncio
import os
from contextlib import asynccontextmanager

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, PullWorkerOptions, Registry,
    WorkerOptions, open_blob_cache,
)

from .application import AdoptionApplicationFlow
from .home_visit import HomeVisitFlow

SERVER_ADDRESS = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")


class AdoptionApp:
    def __init__(self, client: AsyncClient, visit_flow: HomeVisitFlow,
                 application_flow: AdoptionApplicationFlow, registry: Registry, cache) -> None:
        self.client = client
        self.visit_flow = visit_flow
        self.application_flow = application_flow
        self.registry = registry
        self.cache = cache


@asynccontextmanager
async def run_worker(server_address: str = SERVER_ADDRESS, cache_dir: str = ".dex-blob-cache"):
    """Runs the Worker and yields an AdoptionApp holding the Client and Flow instances."""
    cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
    # The Client needs the Registry and the Flows need the Client: build the Registry
    # lazily by creating the Client from a Registry over the same Flow instances.
    holder: dict = {}

    class _Lazy:
        def __getattr__(self, name):
            return getattr(holder["client"], name)

    lazy = _Lazy()
    visit_flow = HomeVisitFlow()
    application_flow = AdoptionApplicationFlow(lazy, visit_flow)  # type: ignore[arg-type]
    registry = Registry([visit_flow, application_flow], allow_async_handlers=True)
    options_worker = WorkerOptions(
        server_address=server_address, pull=PullWorkerOptions(max_concurrent_tasks=16)
    )
    worker = AsyncWorker(registry, cache, options_worker)
    client = AsyncClient(registry, cache, ClientOptions(server_address=server_address))
    holder["client"] = client
    task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        yield AdoptionApp(client, visit_flow, application_flow, registry, cache)
    finally:
        await worker.close()
        await task
        await client.close()
        cache.close()


async def serve_forever() -> None:
    async with run_worker():
        await asyncio.Event().wait()


if __name__ == "__main__":
    asyncio.run(serve_forever())
