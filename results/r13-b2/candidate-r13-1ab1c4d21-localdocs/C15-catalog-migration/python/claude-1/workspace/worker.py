"""Worker process: python worker.py  (env: DEX_SERVER_ADDRESS, DEX_TEST_SERVICES_URL)."""
import signal
import threading

from dex import PullWorkerOptions, Worker, WorkerOptions

from migration.app import REGISTRY, blob_cache, server_address


def main() -> None:
    cache = blob_cache()
    worker = Worker(
        REGISTRY, cache,
        WorkerOptions(server_address=server_address(), pull=PullWorkerOptions(max_concurrent_tasks=8)),
    )
    thread = threading.Thread(target=worker.start, name="dex-worker")
    thread.start()
    worker.wait_pull_registered(timeout=30)
    print("worker ready", flush=True)
    stop = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    signal.signal(signal.SIGINT, lambda *_: stop.set())
    stop.wait()
    worker.close()
    thread.join()
    cache.close()


if __name__ == "__main__":
    main()
