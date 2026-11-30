"""Composition and Worker entry point: python -m budget_revision.app [SERVER_ADDRESS]."""

import asyncio
import sys

from dex import (
    AsyncWorker,
    BlobCacheConfig,
    BlobCache,
    PullWorkerOptions,
    Registry,
    WorkerOptions,
    open_blob_cache,
)

from .budget_revision_flow import BudgetRevisionRoundFlow
from .fake_services import FakeApprovalService, FakeSpreadsheetService

DEFAULT_SERVER_ADDRESS = "127.0.0.1:8801"


def build_flow(
    approvals: FakeApprovalService | None = None, sheets: FakeSpreadsheetService | None = None
) -> BudgetRevisionRoundFlow:
    return BudgetRevisionRoundFlow(approvals or FakeApprovalService(), sheets or FakeSpreadsheetService())


def build_registry(flow: BudgetRevisionRoundFlow) -> Registry:
    return Registry([flow], allow_async_handlers=True)


def open_cache(path: str) -> BlobCache:
    return open_blob_cache(BlobCacheConfig(path, 1 << 28))


async def run_worker(server_address: str) -> None:
    flow = build_flow()
    cache = open_cache(".dex-blob-cache")
    worker = AsyncWorker(
        build_registry(flow),
        cache,
        WorkerOptions(server_address=server_address, pull=PullWorkerOptions(max_concurrent_tasks=16)),
    )
    task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        print(f"worker registered with {server_address}", flush=True)
        await task
    finally:
        await worker.close()
        cache.close()


if __name__ == "__main__":
    asyncio.run(run_worker(sys.argv[1] if len(sys.argv) > 1 else DEFAULT_SERVER_ADDRESS))
