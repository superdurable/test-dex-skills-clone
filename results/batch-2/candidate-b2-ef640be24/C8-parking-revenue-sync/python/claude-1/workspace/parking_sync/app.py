"""Composition: one Flow instance, one Registry, one BlobCache shared by Worker and Client."""

import threading
from contextlib import contextmanager
from typing import Iterator

from dex import (
    BlobCacheConfig, Client, ClientOptions, Registry, Worker, WorkerOptions, open_blob_cache,
)

from parking_sync.flow import ParkingTreasurySyncFlow
from parking_sync.services import ParkingMeterService, TreasuryLedger

DEFAULT_SERVER = "localhost:8801"


def build_flow(
    meters: ParkingMeterService | None = None, ledger: TreasuryLedger | None = None
) -> ParkingTreasurySyncFlow:
    return ParkingTreasurySyncFlow(meters or ParkingMeterService(), ledger or TreasuryLedger())


def open_cache(directory: str):
    return open_blob_cache(BlobCacheConfig(directory, 1 << 28))


@contextmanager
def running_worker(
    flow: ParkingTreasurySyncFlow, server: str = DEFAULT_SERVER, cache_dir: str = ".dex-blob-cache"
) -> Iterator[None]:
    cache = open_cache(cache_dir)
    worker = Worker(Registry([flow]), cache, WorkerOptions(server_address=server))
    thread = threading.Thread(target=worker.start, name="dex-worker", daemon=True)
    thread.start()
    try:
        worker.wait_pull_registered(timeout=30)
        yield
    finally:
        worker.close()
        thread.join(timeout=30)
        cache.close()


def open_client(flow: ParkingTreasurySyncFlow, server: str = DEFAULT_SERVER, cache_dir: str = ".dex-blob-cache") -> tuple[Client, object]:
    cache = open_cache(cache_dir)
    return Client(Registry([flow]), cache, ClientOptions(server_address=server)), cache
