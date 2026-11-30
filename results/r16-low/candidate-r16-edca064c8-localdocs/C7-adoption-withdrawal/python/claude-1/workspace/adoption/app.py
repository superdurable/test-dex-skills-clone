"""Composition: one Registry, one BlobCache, one Worker and Client per process."""
from __future__ import annotations

import asyncio
import os
from contextlib import asynccontextmanager
from collections.abc import AsyncIterator
from dataclasses import dataclass

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, FlowClosingError,
    FlowNotActiveOrNotFoundError, FlowNotFoundError, PullWorkerOptions, Registry,
    RPCInvokeOptions, WorkerOptions, open_blob_cache,
)

from adoption.application_flow import AdoptionApplicationFlow
from adoption.services import Services
from adoption.visit_flow import HomeVisitFlow, VisitReport
from adoption.visit_service import VisitService

DEFAULT_SERVER_ADDRESS = "127.0.0.1:8801"


def server_address() -> str:
    return os.environ.get("DEX_SERVER_ADDRESS", DEFAULT_SERVER_ADDRESS)


@dataclass
class App:
    services: Services
    visit_flow: HomeVisitFlow
    application_flow: AdoptionApplicationFlow
    registry: Registry
    client: AsyncClient


@asynccontextmanager
async def open_app(run_worker: bool) -> AsyncIterator[App]:
    """Open the Client, and also a Worker when run_worker is true."""
    address = server_address()
    services = Services(visits=VisitService())
    visit_flow = HomeVisitFlow(services)
    application_flow = AdoptionApplicationFlow(services, visit_flow)
    registry = Registry([visit_flow, application_flow], allow_async_handlers=True)
    cache = open_blob_cache(BlobCacheConfig(os.environ.get("DEX_BLOB_CACHE_DIR", ".dex-blob-cache"), 1 << 28))
    client = AsyncClient(registry, cache, ClientOptions(server_address=address))
    services.client = client

    async def report_visit(report: VisitReport) -> None:
        # A closed application needs no report; its own reconcile timer is the durable path.
        try:
            await client.invoke_rpc(
                application_flow.record_visit_result, report.report_to, report,
                options=RPCInvokeOptions(request_id=f"report:{report.visit_number}:{report.run_id}"))
        except (FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowClosingError):
            pass

    services.report_visit = report_visit
    worker = None
    worker_task = None
    if run_worker:
        worker = AsyncWorker(
            registry, cache,
            WorkerOptions(server_address=address, pull=PullWorkerOptions(max_concurrent_tasks=16)))
        worker_task = asyncio.create_task(worker.start())
        await worker.wait_pull_registered(timeout=30)
    try:
        yield App(services, visit_flow, application_flow, registry, client)
    finally:
        if worker is not None and worker_task is not None:
            await worker.close()
            await worker_task
        await client.close()
        await services.visits.close()
        cache.close()


async def run_worker_forever() -> None:
    async with open_app(run_worker=True):
        await asyncio.Event().wait()
