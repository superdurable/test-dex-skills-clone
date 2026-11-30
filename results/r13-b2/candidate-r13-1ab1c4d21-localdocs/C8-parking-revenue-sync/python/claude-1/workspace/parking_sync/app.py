"""Composition: registry, worker, client."""
import os
import threading

from dex import (BlobCacheConfig, Client, ClientOptions, PullWorkerOptions, Registry,
                 Worker, WorkerOptions, open_blob_cache)

from .flow import ParkingSyncAgreementFlow

FLOW = ParkingSyncAgreementFlow()
REGISTRY = Registry([FLOW])


def server_address() -> str:
    return os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")


def make_client() -> Client:
    cache = open_blob_cache(BlobCacheConfig(".dex-blob-cache-client", 1 << 28))
    return Client(REGISTRY, cache, ClientOptions(server_address=server_address()))


def run_worker() -> None:
    cache = open_blob_cache(BlobCacheConfig(".dex-blob-cache-worker", 1 << 28))
    worker = Worker(REGISTRY, cache, WorkerOptions(
        server_address=server_address(), pull=PullWorkerOptions(max_concurrent_tasks=16)))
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
        t.join(timeout=30)
        cache.close()
