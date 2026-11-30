"""Composition: one Registry, one Worker, one Client, shared by the whole service."""

import asyncio
from contextlib import asynccontextmanager
from collections.abc import AsyncIterator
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

from translation_service.document_submission_flow import DocumentSubmissionFlow
from translation_service.gateway import Gateway
from translation_service.models import MAX_RUNNING_PER_ACCOUNT, VENDOR_ACCOUNT_COUNT
from translation_service.translation_job_flow import TranslationJobFlow
from translation_service.vendor import VendorService
from translation_service.vendor_account_flow import VendorAccountFlow

DEFAULT_SERVER_ADDRESS = "127.0.0.1:8801"

# Every running translation holds one Worker slot while it waits on the vendor
# (long call with heartbeats), so slots must cover all accounts at full load,
# plus the dispatch, reconcile, and submission Steps. RPCs get their own slots.
WORKER_TASK_SLOTS = VENDOR_ACCOUNT_COUNT * MAX_RUNNING_PER_ACCOUNT + 60
RESERVED_RPC_SLOTS = 10
MIN_OPEN_SLOTS = 20  # adaptive: an idle Worker holds few Server streams


@dataclass(frozen=True)
class Flows:
    submission: DocumentSubmissionFlow
    account: VendorAccountFlow
    job: TranslationJobFlow


def build_flows(gateway: Gateway, vendor: VendorService) -> Flows:
    return Flows(
        submission=DocumentSubmissionFlow(gateway),
        account=VendorAccountFlow(gateway),
        job=TranslationJobFlow(gateway, vendor),
    )


@dataclass(frozen=True)
class Application:
    client: AsyncClient
    flows: Flows


@asynccontextmanager
async def run_application(
    server_address: str = DEFAULT_SERVER_ADDRESS,
    vendor: VendorService | None = None,
    blob_cache_dir: str = ".dex-blob-cache",
    run_worker: bool = True,
) -> AsyncIterator[Application]:
    """Start the Worker (unless run_worker is false) and yield a ready Client."""
    gateway = Gateway()
    flows = build_flows(gateway, vendor or VendorService())
    cache = open_blob_cache(BlobCacheConfig(blob_cache_dir, 1 << 28))
    registry = Registry(
        [flows.submission, flows.account, flows.job], allow_async_handlers=True
    )
    client = AsyncClient(registry, cache, ClientOptions(server_address=server_address))
    gateway.attach(client, flows.account, flows.job)
    worker = AsyncWorker(
        registry,
        cache,
        WorkerOptions(
            server_address=server_address,
            pull=PullWorkerOptions(
                max_concurrent_tasks=WORKER_TASK_SLOTS,
                reserved_rpc_tasks=RESERVED_RPC_SLOTS,
                min_open_slots=MIN_OPEN_SLOTS,
            ),
        ),
    )
    worker_task = asyncio.create_task(worker.start()) if run_worker else None
    try:
        if worker_task is not None:
            await worker.wait_pull_registered(timeout=30)
        yield Application(client, flows)
    finally:
        if worker_task is not None:
            await worker.close()
            await worker_task
        await client.close()
        cache.close()
