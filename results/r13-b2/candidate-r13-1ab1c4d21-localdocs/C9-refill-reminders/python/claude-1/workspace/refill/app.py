"""Composition: one registry shared by Worker and Client."""
import os
import threading

from dex import BlobCacheConfig, Client, ClientOptions, Registry, Worker, WorkerOptions, open_blob_cache

from .flow import RefillReminderFlow

FLOW = RefillReminderFlow()
SERVER = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")
CACHE_DIR = os.environ.get("DEX_BLOB_CACHE_DIR", ".dex-blob-cache")


def make_registry() -> Registry:
    return Registry([FLOW])


def run_worker() -> None:
    cache = open_blob_cache(BlobCacheConfig(CACHE_DIR, 1 << 28))
    worker = Worker(make_registry(), cache, WorkerOptions(server_address=SERVER))
    t = threading.Thread(target=worker.start, daemon=True)
    t.start()
    worker.wait_pull_registered(timeout=30)
    print("worker ready", flush=True)
    try:
        t.join()
    except KeyboardInterrupt:
        pass
    finally:
        worker.close()
        t.join(10)
        cache.close()
