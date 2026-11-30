"""Composition: Registry, Worker, Client."""
from __future__ import annotations

import asyncio
import os
from contextlib import asynccontextmanager

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, PullWorkerOptions, Registry,
    WorkerOptions, open_blob_cache,
)

from .common import Deps
from .fieldwork import FieldworkFlow
from .study import StudyFlow

DEFAULT_DEX_ADDRESS = "127.0.0.1:8801"


def build_flows(deps: Deps) -> tuple[FieldworkFlow, StudyFlow]:
    fw, st = FieldworkFlow(deps), StudyFlow(deps)
    deps.fieldwork_flow, deps.study_flow = fw, st
    return fw, st


@asynccontextmanager
async def running_app(server_address: str | None = None, with_worker: bool = True, cache_dir: str = ".dex-blob-cache"):
    """Yield Deps with a connected Client; runs a Worker in-process when with_worker."""
    address = server_address or os.environ.get("DEX_SERVER_ADDRESS", DEFAULT_DEX_ADDRESS)
    deps = Deps()
    fw, st = build_flows(deps)
    cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
    registry = Registry([fw, st], allow_async_handlers=True)
    client = AsyncClient(registry, cache, ClientOptions(server_address=address))
    deps.client = client
    worker = task = None
    try:
        if with_worker:
            worker = AsyncWorker(registry, cache, WorkerOptions(
                server_address=address, pull=PullWorkerOptions(max_concurrent_tasks=16)))
            task = asyncio.create_task(worker.start())
            await worker.wait_pull_registered(timeout=30)
        yield deps
    finally:
        if worker is not None:
            await worker.close()
            await task
        await client.close()
        cache.close()
