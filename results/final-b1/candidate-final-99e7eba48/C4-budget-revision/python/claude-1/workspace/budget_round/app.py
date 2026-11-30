import threading
from datetime import timedelta

from dex import (
    BlobCacheConfig, Client, ClientOptions, PullWorkerOptions, Registry, Worker,
    WorkerOptions, open_blob_cache,
)

from .flow import BudgetRevisionRoundFlow

FLOW = BudgetRevisionRoundFlow()


class Application:
    """Worker (thread) + Client sharing one Registry and blob cache."""

    def __init__(self, server_address: str = "127.0.0.1:8801", cache_dir: str = ".dex-blob-cache") -> None:
        self.cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
        self.registry = Registry([FLOW])
        self.worker = Worker(self.registry, self.cache, WorkerOptions(
            server_address=server_address, pull=PullWorkerOptions(max_concurrent_tasks=16)))
        self.client = Client(self.registry, self.cache, ClientOptions(server_address=server_address))
        self._thread = threading.Thread(target=self.worker.start, daemon=True)

    def start(self) -> None:
        self._thread.start()
        self.worker.wait_pull_registered(timeout=30)

    def close(self) -> None:
        self.worker.close()
        self._thread.join(timeout=30)
        self.client.close()
        self.cache.close()
