"""Wiring: flows, registry, worker."""
import asyncio
import os
import signal

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, PullWorkerOptions,
    Registry, WorkerOptions, open_blob_cache,
)

from .grade_flow import GradeSheetFlow
from .session_flow import MarkingSessionFlow


class Deps:
    """Late-bound collaborators for the flows (client, the other flow)."""
    client = None
    session_flow = None
    grade_flow = None


def build_flows(deps: Deps | None = None):
    deps = deps or Deps()
    deps.grade_flow = GradeSheetFlow(deps)
    deps.session_flow = MarkingSessionFlow(deps)
    return deps


def build_registry(deps: Deps) -> Registry:
    return Registry([deps.session_flow, deps.grade_flow], allow_async_handlers=True)


async def run_worker(server_address: str, blob_dir: str = ".dex-blob-cache") -> None:
    deps = build_flows()
    registry = build_registry(deps)
    cache = open_blob_cache(BlobCacheConfig(blob_dir, 1 << 30))
    worker = AsyncWorker(
        registry, cache,
        WorkerOptions(server_address=server_address,
                      pull=PullWorkerOptions(max_concurrent_tasks=64)),
    )
    client = AsyncClient(registry, cache, ClientOptions(server_address=server_address))
    deps.client = client
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, stop.set)
    task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        print(f"marking worker ready pid={os.getpid()} server={server_address}", flush=True)
        stopper = asyncio.create_task(stop.wait())
        await asyncio.wait({task, stopper}, return_when=asyncio.FIRST_COMPLETED)
    finally:
        await worker.close()
        await task
        await client.close()
        cache.close()
