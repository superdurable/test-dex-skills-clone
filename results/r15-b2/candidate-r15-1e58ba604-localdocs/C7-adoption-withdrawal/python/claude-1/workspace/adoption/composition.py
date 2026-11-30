import os

from dex import (
    BlobCacheConfig, Client, ClientOptions, PullWorkerOptions, Registry, Worker, WorkerOptions, open_blob_cache,
)

from .adoption_application_flow import AdoptionApplicationFlow, DexServices
from .home_visit_flow import HomeVisitFlow

SERVER_ADDRESS = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")


class Application:
    """One Registry/BlobCache shared by the Worker and the Client."""

    def __init__(self, server_address: str = SERVER_ADDRESS, cache_dir: str = ".dex-blob-cache") -> None:
        self.services = DexServices()
        self.visit_flow = HomeVisitFlow()
        self.application_flow = AdoptionApplicationFlow(self.services)
        self.registry = Registry([self.visit_flow, self.application_flow])
        self.cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
        self.client = Client(self.registry, self.cache, ClientOptions(server_address=server_address))
        self.services.client = self.client
        self.services.visit_flow = self.visit_flow
        self._server_address = server_address
        self.worker: Worker | None = None

    def make_worker(self) -> Worker:
        self.worker = Worker(
            self.registry, self.cache,
            WorkerOptions(server_address=self._server_address, pull=PullWorkerOptions(max_concurrent_tasks=16)),
        )
        return self.worker

    def close(self) -> None:
        self.client.close()
        self.cache.close()
