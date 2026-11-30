import os
from pathlib import Path

import httpx
from dex import AsyncClient, BlobCacheConfig, ClientOptions, Registry, open_blob_cache

from .grading import SheetGradingFlow
from .session import MarkingSessionFlow


class Runtime:
    def __init__(self, scoring: httpx.AsyncClient | None = None) -> None:
        self.address = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")
        self.grading = SheetGradingFlow(scoring)
        self.session = MarkingSessionFlow(self.grading)
        self.registry = Registry([self.session, self.grading], allow_async_handlers=True)
        state = Path(os.environ.get("EXAM_MARKING_STATE_DIR", ".dex/exam-marking"))
        cache_kind = "worker" if scoring is not None else "controller"
        self.cache = open_blob_cache(BlobCacheConfig(str(state / cache_kind), 128 << 20))
        self.client = AsyncClient(self.registry, self.cache, ClientOptions(server_address=self.address))
        self.session.launch.client = self.client
        self.session.await_grading.client = self.client

    async def __aenter__(self) -> "Runtime":
        return self

    async def __aexit__(self, *exc_info: object) -> None:
        try:
            await self.client.close()
        finally:
            self.cache.close()
