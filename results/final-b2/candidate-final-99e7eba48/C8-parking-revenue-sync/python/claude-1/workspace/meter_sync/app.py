"""Worker and Client wiring."""

from __future__ import annotations

import os

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, Registry, WorkerOptions,
    open_blob_cache,
)

from .flow import ParkingTreasurySyncFlow
from .services import ParkingTakings, TreasuryLedger

SERVER_ADDRESS = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")


def build(server_address: str = SERVER_ADDRESS, cache_dir: str = ".dex-blob-cache",
          ledger: TreasuryLedger | None = None):
    flow = ParkingTreasurySyncFlow(ParkingTakings(), ledger or TreasuryLedger())
    registry = Registry([flow], allow_async_handlers=True)
    cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
    worker = AsyncWorker(registry, cache, WorkerOptions(server_address=server_address))
    client = AsyncClient(registry, cache, ClientOptions(server_address=server_address))
    return flow, worker, client
