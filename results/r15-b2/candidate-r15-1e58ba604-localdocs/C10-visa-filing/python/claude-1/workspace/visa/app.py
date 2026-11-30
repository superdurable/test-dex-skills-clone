"""Composition: registry, worker and client wiring."""
import os
import tempfile
import threading
from dataclasses import dataclass

from dex import (
    BlobCacheConfig, Client, ClientOptions, PullWorkerOptions, Registry, Worker, WorkerOptions,
    open_blob_cache,
)

from .flow import VisaApplicationFlow

FLOW = VisaApplicationFlow()


def server_address() -> str:
    return os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")


def new_cache():
    d = os.environ.get("VISA_BLOB_CACHE") or os.path.join(tempfile.gettempdir(), f"visa-blob-{os.getpid()}")
    return open_blob_cache(BlobCacheConfig(d, 1 << 28))


@dataclass
class Runtime:
    registry: Registry
    cache: object
    worker: Worker
    client: Client
    thread: threading.Thread

    def close(self) -> None:
        self.worker.close()
        self.thread.join(timeout=30)
        self.client.close()
        self.cache.close()


def start_runtime() -> Runtime:
    cache = new_cache()
    registry = Registry([FLOW])
    addr = server_address()
    worker = Worker(registry, cache, WorkerOptions(server_address=addr, pull=PullWorkerOptions(max_concurrent_tasks=16)))
    client = Client(registry, cache, ClientOptions(server_address=addr))
    thread = threading.Thread(target=worker.start, daemon=True)
    thread.start()
    worker.wait_pull_registered(timeout=30)
    return Runtime(registry, cache, worker, client, thread)
