"""Composition: Registry, Worker (thread), Client."""
import threading
from dataclasses import dataclass

from dex import (
    BlobCacheConfig, Client, ClientOptions, PullWorkerOptions, Registry, Worker,
    WorkerOptions, open_blob_cache,
)

from .flows import CatalogMigrationFlow, PageBufferFlow, deps


@dataclass
class App:
    migration_flow: CatalogMigrationFlow
    client: Client
    worker: Worker | None
    thread: threading.Thread | None
    cache: object

    def close(self) -> None:
        if self.worker is not None:
            self.worker.close()
            if self.thread is not None:
                self.thread.join(timeout=60)
        self.client.close()
        self.cache.close()


def build(server_address: str, run_worker: bool, cache_dir: str = ".dex-blob-cache") -> App:
    migration_flow = CatalogMigrationFlow()
    page_flow = PageBufferFlow()
    registry = Registry([migration_flow, page_flow])
    cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
    client = Client(registry, cache, ClientOptions(server_address=server_address))
    deps.client, deps.page_flow = client, page_flow
    worker = thread = None
    if run_worker:
        worker = Worker(
            registry, cache,
            WorkerOptions(server_address=server_address,
                          pull=PullWorkerOptions(max_concurrent_tasks=16)),
        )
        thread = threading.Thread(target=worker.start, name="dex-worker", daemon=True)
        thread.start()
        worker.wait_pull_registered(timeout=30)
    return App(migration_flow, client, worker, thread, cache)
