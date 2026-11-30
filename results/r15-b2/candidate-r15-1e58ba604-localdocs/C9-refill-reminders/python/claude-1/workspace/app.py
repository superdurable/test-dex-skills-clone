import os
import threading
from dex import (BlobCacheConfig, Client, ClientOptions, PullWorkerOptions, Registry, Worker,
                 WorkerOptions, open_blob_cache)
from refill_reminder_flow import RefillReminderFlow

SERVER = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")
FLOW = RefillReminderFlow()
REGISTRY = Registry([FLOW])


def open_cache():
    return open_blob_cache(BlobCacheConfig(os.environ.get("DEX_BLOB_CACHE", ".dex-blob-cache"), 1 << 28))


def make_client(cache) -> Client:
    return Client(REGISTRY, cache, ClientOptions(server_address=SERVER))


def start_worker(cache):
    worker = Worker(REGISTRY, cache, WorkerOptions(server_address=SERVER, pull=PullWorkerOptions(max_concurrent_tasks=16)))
    t = threading.Thread(target=worker.start, daemon=True)
    t.start()
    worker.wait_pull_registered(timeout=30)
    return worker, t
