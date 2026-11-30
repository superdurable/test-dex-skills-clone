"""Wiring: registry, worker, client, controller."""

import threading
from contextlib import contextmanager
from typing import Iterator

from dex import (
    BlobCacheConfig, Client, ClientOptions, Registry, Worker, WorkerOptions, open_blob_cache,
)

from archive.controller import DigitizationController
from archive.flow import DigitizationFlow, ServiceFn
from archive.services import correct_colors, recognize_text


@contextmanager
def running_controller(
    server_address: str,
    cache_dir: str = ".dex-blob-cache",
    ocr: ServiceFn = recognize_text,
    color: ServiceFn = correct_colors,
) -> Iterator[DigitizationController]:
    cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
    flow = DigitizationFlow(ocr, color)
    registry = Registry([flow])
    worker = Worker(registry, cache, WorkerOptions(server_address=server_address))
    client = Client(registry, cache, ClientOptions(server_address=server_address))
    thread = threading.Thread(target=worker.start, daemon=True)
    thread.start()
    try:
        worker.wait_pull_registered(timeout=30)
        yield DigitizationController(client, flow)
    finally:
        worker.close()
        thread.join(timeout=30)
        client.close()
        cache.close()
