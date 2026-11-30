"""Shared wiring: one Flow instance, registry, and blob cache per process."""
import os

from dex import BlobCacheConfig, ClientOptions, Registry, WorkerOptions, open_blob_cache

from .flow import CatalogMigrationFlow

FLOW = CatalogMigrationFlow()
REGISTRY = Registry([FLOW])


def server_address() -> str:
    return os.environ.get("DEX_SERVER_ADDRESS", "localhost:8801")


def blob_cache():
    return open_blob_cache(BlobCacheConfig(os.environ.get("DEX_BLOB_CACHE", ".dex-blob-cache"), 1 << 30))


def client_options() -> ClientOptions:
    return ClientOptions(server_address=server_address())
