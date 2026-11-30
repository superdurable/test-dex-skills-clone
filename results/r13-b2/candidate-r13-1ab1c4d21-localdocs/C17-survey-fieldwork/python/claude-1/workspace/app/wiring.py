import asyncio
import os

from dex import (AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, PullWorkerOptions,
                 Registry, WorkerOptions, open_blob_cache)

from .flows import FieldworkFlow, StudyFlow
from .panel import PanelService


class App:
    def __init__(self, server_address: str, cache_dir: str) -> None:
        self.panel = PanelService()
        self.fieldwork = FieldworkFlow(self.panel)
        self.study = StudyFlow(self.fieldwork)
        self.cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
        self.registry = Registry([self.fieldwork, self.study], allow_async_handlers=True)
        self.client = AsyncClient(self.registry, self.cache, ClientOptions(server_address=server_address))
        self.study.bind_client(self.client)
        self.worker = AsyncWorker(self.registry, self.cache, WorkerOptions(
            server_address=server_address, pull=PullWorkerOptions(max_concurrent_tasks=32)))

    async def run_worker(self) -> None:
        task = asyncio.create_task(self.worker.start())
        try:
            await self.worker.wait_pull_registered(timeout=30)
            print("worker ready", flush=True)
            await task
        finally:
            await self.close(task)

    async def close(self, task=None) -> None:
        await self.worker.close()
        if task is not None:
            try:
                await task
            except BaseException:
                pass
        await self.client.close()
        await self.panel.close()
        self.cache.close()
