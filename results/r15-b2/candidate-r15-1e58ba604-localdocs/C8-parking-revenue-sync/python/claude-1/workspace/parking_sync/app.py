import os
from dex import (Client, ClientOptions, BlobCacheConfig, Registry, Worker, WorkerOptions, open_blob_cache)
from .flow import AGREEMENT_FLOW

SERVER = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")


def build():
    cache = open_blob_cache(BlobCacheConfig(os.environ.get("DEX_BLOB_CACHE", ".dex-blob-cache"), 1 << 28))
    registry = Registry([AGREEMENT_FLOW])
    return cache, registry
