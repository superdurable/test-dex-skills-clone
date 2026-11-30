"""Composition: registry, worker and client."""
import threading
from dataclasses import dataclass

from dex import (
    BlobCacheConfig, Client, ClientOptions, PullWorkerOptions, Registry, Worker, WorkerOptions,
    open_blob_cache,
)

from .application import AdoptionApplicationFlow
from .config import ClientRef, dex_address
from .home_visit import HomeVisitFlow


@dataclass
class Runtime:
    client: Client
    application_flow: AdoptionApplicationFlow
    visit_flow: HomeVisitFlow
    worker: Worker
    thread: threading.Thread
    cache: object

    def close(self) -> None:
        self.worker.close()
        self.thread.join(timeout=30)
        self.client.close()
        self.cache.close()


def start_runtime(address: str | None = None, cache_dir: str = ".dex-blob-cache") -> Runtime:
    address = address or dex_address()
    ref = ClientRef()
    visit_flow = HomeVisitFlow()
    application_flow = AdoptionApplicationFlow(ref, visit_flow)
    registry = Registry([application_flow, visit_flow])
    cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 30))
    client = Client(registry, cache, ClientOptions(server_address=address))
    ref.client = client
    worker = Worker(
        registry, cache,
        WorkerOptions(server_address=address, pull=PullWorkerOptions(max_concurrent_tasks=16)),
    )
    thread = threading.Thread(target=worker.start, daemon=True)
    thread.start()
    worker.wait_pull_registered(timeout=30)
    return Runtime(client, application_flow, visit_flow, worker, thread, cache)
