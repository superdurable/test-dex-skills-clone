"""Composition: one Registry, one BlobCache, one Worker, one Client."""

import asyncio
from dataclasses import dataclass, field

from dex import (
    AsyncClient,
    AsyncWorker,
    BlobCacheConfig,
    ClientOptions,
    PullWorkerOptions,
    Registry,
    WorkerOptions,
    open_blob_cache,
)

from .flow import TravelConversationFlow
from .services import Services


@dataclass
class TravelApplication:
    server_address: str
    cache_dir: str
    services: Services = field(default_factory=Services)

    async def __aenter__(self) -> "TravelApplication":
        self.cache = open_blob_cache(BlobCacheConfig(self.cache_dir, 1 << 28))
        self.flow = TravelConversationFlow(self.services)  # one instance, shared by Registry and Client
        self.registry = Registry([self.flow], allow_async_handlers=True)
        self.worker = AsyncWorker(
            self.registry, self.cache,
            WorkerOptions(server_address=self.server_address,
                          pull=PullWorkerOptions(max_concurrent_tasks=16)),
        )
        self.client = AsyncClient(self.registry, self.cache, ClientOptions(server_address=self.server_address))
        self._worker_task = asyncio.create_task(self.worker.start())
        try:
            await self.worker.wait_pull_registered(timeout=30)
        except BaseException:
            await self.__aexit__(None, None, None)
            raise
        return self

    async def __aexit__(self, *exc: object) -> None:
        await self.worker.close()
        await self._worker_task
        await self.client.close()
        self.cache.close()
