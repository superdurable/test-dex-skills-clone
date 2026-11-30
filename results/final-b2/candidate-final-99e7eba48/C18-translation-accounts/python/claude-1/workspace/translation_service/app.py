"""Composition: one Registry, one Worker, one Client."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass

from dex import (
    AsyncClient,
    AsyncWorker,
    BlobCacheConfig,
    ClientOptions,
    PullWorkerOptions,
    Registry,
    WorkerOptions,
    open_blob_cache,
)

from .clients import ClientHolder
from .models import AccountPolicy
from .translation_job import TranslationJobFlow
from .vendor import FixedResultVendor, VendorService
from .vendor_account import VendorAccountFlow


@dataclass
class Application:
    client: AsyncClient
    job_flow: TranslationJobFlow
    account_flow: VendorAccountFlow
    policy: AccountPolicy


@asynccontextmanager
async def run_application(
    server_address: str,
    policy: AccountPolicy | None = None,
    vendor: VendorService | None = None,
    blob_cache_dir: str = ".dex-blob-cache",
) -> AsyncIterator[Application]:
    policy = policy or AccountPolicy()
    clients = ClientHolder()

    # The two Flows call each other's RPCs, so the account Flow gets the job Flow by
    # reference after both exist.
    class _JobRef:
        flow: TranslationJobFlow | None = None

        def __getattr__(self, name: str):
            assert self.flow is not None
            return getattr(self.flow, name)

    job_ref = _JobRef()
    account_flow = VendorAccountFlow(clients, job_ref)
    job_flow = TranslationJobFlow(clients, policy, vendor or FixedResultVendor(), account_flow)
    job_ref.flow = job_flow

    cache = open_blob_cache(BlobCacheConfig(blob_cache_dir, 1 << 28))
    registry = Registry([job_flow, account_flow], allow_async_handlers=True)
    worker = AsyncWorker(
        registry,
        cache,
        WorkerOptions(
            server_address=server_address, pull=PullWorkerOptions(max_concurrent_tasks=32)
        ),
    )
    client = AsyncClient(registry, cache, ClientOptions(server_address=server_address))
    clients.set(client)
    worker_task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        yield Application(client, job_flow, account_flow, policy)
    finally:
        await worker.close()
        await worker_task
        await client.close()
        cache.close()
