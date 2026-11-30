"""Composition: one Registry, one BlobCache, one Worker, one Client."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, PullWorkerOptions,
    Registry, WorkerOptions, open_blob_cache,
)

from .flows import ClientHolder, GradingFlow, SessionFlow


@dataclass
class MarkingApp:
    address: str
    cache_dir: str = ".marking-blob-cache"

    def __post_init__(self) -> None:
        self.holder = ClientHolder()
        self.grading_flow = GradingFlow()
        self.session_flow = SessionFlow(self.holder, self.grading_flow)
        self.registry = Registry([self.session_flow, self.grading_flow], allow_async_handlers=True)
        self.cache = open_blob_cache(BlobCacheConfig(self.cache_dir, 1 << 28))
        self.client = AsyncClient(self.registry, self.cache, ClientOptions(server_address=self.address))
        self.holder.client = self.client
        self.worker: AsyncWorker | None = None
        self._task: asyncio.Task[None] | None = None

    async def start_worker(self, max_tasks: int = 64) -> None:
        # 10 grading slots + a few Steps/RPCs; each slot's GradeSheet is long-lived.
        self.worker = AsyncWorker(
            self.registry, self.cache,
            WorkerOptions(server_address=self.address, pull=PullWorkerOptions(max_concurrent_tasks=max_tasks)),
        )
        self._task = asyncio.create_task(self.worker.start())
        await self.worker.wait_pull_registered(timeout=30)

    async def close(self) -> None:
        if self.worker is not None:
            await self.worker.close()
            if self._task is not None:
                await self._task
        await self.client.close()
        self.cache.close()
