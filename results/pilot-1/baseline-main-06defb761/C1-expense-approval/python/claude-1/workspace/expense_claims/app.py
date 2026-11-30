"""Composition: one Registry, Worker, and Client for the application."""
import asyncio
from contextlib import asynccontextmanager
from datetime import timedelta
from typing import AsyncIterator

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, PullWorkerOptions, Registry,
    WorkerOptions, open_blob_cache,
)

from .controller import ClaimController
from .flow import ESCALATION_AFTER, ExpenseClaimFlow
from .services import PayrollService, fake_payroll


@asynccontextmanager
async def running_application(
    server_address: str,
    payroll: PayrollService = fake_payroll,
    escalation_after: timedelta = ESCALATION_AFTER,
    blob_cache_dir: str = ".dex-blob-cache",
) -> AsyncIterator[ClaimController]:
    flow = ExpenseClaimFlow(payroll, escalation_after)
    cache = open_blob_cache(BlobCacheConfig(blob_cache_dir, 1 << 28))
    registry = Registry([flow], allow_async_handlers=True)
    worker = AsyncWorker(registry, cache, WorkerOptions(
        server_address=server_address, pull=PullWorkerOptions(max_concurrent_tasks=8)))
    client = AsyncClient(registry, cache, ClientOptions(server_address=server_address))
    worker_task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        yield ClaimController(client, flow)
    finally:
        await worker.close()
        await worker_task
        await client.close()
        cache.close()
