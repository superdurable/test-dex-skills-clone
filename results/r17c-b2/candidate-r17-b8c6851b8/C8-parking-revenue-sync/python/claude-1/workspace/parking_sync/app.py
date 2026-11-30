import os

from dex import BlobCacheConfig, Registry, open_blob_cache

from .flow import ParkingLedgerSyncFlow

FLOW = ParkingLedgerSyncFlow()


def server_address() -> str:
    return os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")


def new_registry() -> Registry:
    return Registry([FLOW], allow_async_handlers=True)


def new_cache():
    return open_blob_cache(
        BlobCacheConfig(os.environ.get("DEX_BLOB_CACHE_DIR", ".dex-blob-cache"), 1 << 28)
    )
