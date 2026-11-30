"""Composition: Flows, Registry, Worker and Client."""
import asyncio
import os

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, PullWorkerOptions, Registry,
    WorkerOptions, open_blob_cache,
)

from .fieldwork_flow import FieldworkFlow
from .panel import PanelService
from .study_flow import Deps, StudyFlow

DEFAULT_ADDRESS = "127.0.0.1:8801"


class App:
    def __init__(self, address: str | None = None, cache_dir: str = ".fieldwork-blob-cache") -> None:
        self.address = address or os.environ.get("DEX_ADDRESS", DEFAULT_ADDRESS)
        self.deps = Deps()
        self.fieldwork = FieldworkFlow(PanelService())
        self.study = StudyFlow(self.deps, self.fieldwork)
        self.cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
        self.registry = Registry([self.study, self.fieldwork], allow_async_handlers=True)
        self.client = AsyncClient(self.registry, self.cache, ClientOptions(server_address=self.address))
        self.deps.client = self.client

    async def run_worker(self) -> None:
        worker = AsyncWorker(
            self.registry, self.cache,
            WorkerOptions(server_address=self.address, pull=PullWorkerOptions(max_concurrent_tasks=16)),
        )
        task = asyncio.create_task(worker.start())
        try:
            await worker.wait_pull_registered(timeout=30)
            print("worker ready", flush=True)
            await task
        finally:
            await worker.close()
            await asyncio.gather(task, return_exceptions=True)

    async def close(self) -> None:
        await self.client.close()
        self.cache.close()
