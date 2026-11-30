"""Worker process. Usage: DEX_SERVER_ADDRESS=host:port python worker.py"""
import os
import signal
import threading

from dex import BlobCacheConfig, PullWorkerOptions, Worker, WorkerOptions, open_blob_cache

from po_app.registry import make_registry


def main() -> None:
    addr = os.environ.get("DEX_SERVER_ADDRESS", "localhost:8801")
    cache = open_blob_cache(BlobCacheConfig(os.environ.get("DEX_BLOB_CACHE", ".dex-blob-cache"), 1 << 28))
    worker = Worker(make_registry(), cache, WorkerOptions(
        server_address=addr, pull=PullWorkerOptions(max_concurrent_tasks=16)))
    thread = threading.Thread(target=worker.start, daemon=True)
    thread.start()
    worker.wait_pull_registered(timeout=30)
    print("worker ready", flush=True)
    stop = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    signal.signal(signal.SIGINT, lambda *_: stop.set())
    stop.wait()
    worker.close()
    thread.join(timeout=30)
    cache.close()


if __name__ == "__main__":
    main()
