"""Wiring: registry, worker and client for the expense claim flow."""

from .flow import ExpenseClaimFlow
from .payroll import PayrollService

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, Registry,
    WorkerOptions, open_blob_cache,
)


class ExpenseClaimApp:
    def __init__(self, server_address: str, blob_cache_dir: str, payroll: PayrollService | None = None):
        self.flow = ExpenseClaimFlow(payroll or PayrollService())
        registry = Registry([self.flow], allow_async_handlers=True)
        self._cache = open_blob_cache(BlobCacheConfig(blob_cache_dir, 1 << 28))
        self.worker = AsyncWorker(registry, self._cache, WorkerOptions(server_address=server_address))
        self.client = AsyncClient(registry, self._cache, ClientOptions(server_address=server_address))

    async def close(self) -> None:
        await self.worker.close()
        await self.client.close()
        self._cache.close()
