"""Composition: one Registry, one Worker, one Client."""
from __future__ import annotations

import asyncio
import tempfile
from dataclasses import dataclass

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, PullWorkerOptions, Registry,
    WorkerOptions, open_blob_cache,
)

from . import config
from .flows import Deps, SubmissionFlow, TranslationJobFlow, VendorAccountFlow


@dataclass
class Application:
    deps: Deps
    registry: Registry
    cache: object
    client: AsyncClient
    worker: AsyncWorker | None = None
    worker_task: asyncio.Task | None = None

    async def start_worker(self, address: str) -> None:
        self.worker = AsyncWorker(
            self.registry, self.cache,
            WorkerOptions(server_address=address,
                          pull=PullWorkerOptions(max_concurrent_tasks=200, reserved_rpc_tasks=32)))
        self.worker_task = asyncio.create_task(self.worker.start())
        await self.worker.wait_pull_registered(timeout=30)

    async def close(self) -> None:
        if self.worker is not None:
            await self.worker.close()
            if self.worker_task is not None:
                await self.worker_task
        await self.client.close()
        self.cache.close()


def build(address: str | None = None, cache_dir: str | None = None) -> Application:
    address = address or config.server_address()
    deps = Deps()
    deps.job_flow = TranslationJobFlow()
    deps.submission_flow = SubmissionFlow(deps)
    deps.account_flow = VendorAccountFlow(deps)
    registry = Registry([deps.job_flow, deps.submission_flow, deps.account_flow],
                        allow_async_handlers=True)
    cache = open_blob_cache(BlobCacheConfig(cache_dir or tempfile.mkdtemp(prefix="translation-blob-"), 1 << 28))
    client = AsyncClient(registry, cache, ClientOptions(server_address=address))
    deps.client = client
    return Application(deps, registry, cache, client)
