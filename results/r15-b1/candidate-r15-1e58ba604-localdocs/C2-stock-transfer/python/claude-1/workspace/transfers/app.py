"""Composition: one Registry, one BlobCache, shared by Worker and Client."""
import os
import threading
from datetime import timedelta

from dex import (
    BlobCacheConfig, Client, ClientOptions, Registry, Worker, WorkerOptions, open_blob_cache,
)

from .flow import StockTransferFlow

FLOW = StockTransferFlow()


def server_address() -> str:
    return os.environ.get("DEX_SERVER_ADDRESS", "localhost:8801")


def cache_dir() -> str:
    return os.environ.get("TRANSFERS_BLOB_CACHE", ".blob-cache")


def make_registry() -> Registry:
    return Registry([FLOW])


def make_client() -> tuple[Client, object]:
    cache = open_blob_cache(BlobCacheConfig(cache_dir(), 1 << 28))
    return Client(make_registry(), cache, ClientOptions(server_address=server_address())), cache


class WorkerRunner:
    """Runs the Worker on a thread; use as a context manager."""

    def __init__(self) -> None:
        self.cache = open_blob_cache(BlobCacheConfig(cache_dir(), 1 << 28))
        self.worker = Worker(make_registry(), self.cache, WorkerOptions(server_address=server_address()))
        self.thread = threading.Thread(target=self.worker.start, daemon=True)

    def __enter__(self):
        self.thread.start()
        self.worker.wait_pull_registered(timeout=30)
        return self

    def __exit__(self, *exc):
        self.worker.close()
        self.thread.join(timeout=60)
        self.cache.close()
