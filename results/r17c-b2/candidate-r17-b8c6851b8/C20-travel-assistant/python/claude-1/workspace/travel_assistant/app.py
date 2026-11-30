"""Composition: one Flow instance, one Registry, shared by the Worker and the Client."""
from __future__ import annotations

import os
import tempfile

from dex import BlobCacheConfig, Registry, open_blob_cache

from .flow import TravelAssistantFlow

FLOW = TravelAssistantFlow()
REGISTRY = Registry([FLOW], allow_async_handlers=True)


def server_address() -> str:
    return os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")


def open_cache():
    # One private directory per process: processes must not share a blob cache directory.
    return open_blob_cache(BlobCacheConfig(os.environ.get("DEX_BLOB_CACHE_DIR") or tempfile.mkdtemp(prefix="dex-blob-cache-"), 1 << 28))
