"""Composition: wires both Flows, their cross-Flow gateways, the Worker, and the Client."""

from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from typing import AsyncIterator

from dex import (
    AsyncClient,
    AsyncWorker,
    BlobCacheConfig,
    ClientOptions,
    FlowNotActiveOrNotFoundError,
    FlowStatus,
    Registry,
    StopFlowOptions,
    StopType,
    WorkerOptions,
    open_blob_cache,
)

from .adoption_application_flow import (
    AdoptionApplicationFlow,
    application_flow_id,
    application_number_of,
)
from .home_visit_flow import (
    HomeVisitFlow,
    HomeVisitRequest,
    VisitOutcome,
    home_visit_flow_id,
    start_home_visit,
)
from .services import FixedVisitService, VisitService


@dataclass
class _ClientHolder:
    """The Flows need a Client; the Client needs the Registry that holds the Flows."""

    client: AsyncClient | None = None

    def get(self) -> AsyncClient:
        if self.client is None:
            raise RuntimeError("Client is not ready")
        return self.client


class _VisitGateway:
    """The application's way to start and stop its home visit (a separate top-level Flow)."""

    def __init__(self, holder: _ClientHolder, flows: "AdoptionFlows") -> None:
        self._holder = holder
        self._flows = flows

    async def start_visit(self, request: HomeVisitRequest) -> None:
        await start_home_visit(self._holder.get(), self._flows.home_visit, request)

    async def stop_visit(self, visit_number: str) -> bool:
        client = self._holder.get()
        flow_id = home_visit_flow_id(visit_number)
        try:
            await client.stop_flow(
                flow_id,
                StopFlowOptions(type=StopType.TERMINATE, reason="adoption application withdrawn"),
            )
            return True
        except FlowNotActiveOrNotFoundError:
            # Already closed. If an earlier attempt of this same withdrawal terminated it,
            # it still counts as stopped by us; a visit that finished on its own does not.
            info = await client.describe_flow(flow_id)
            return info.status is FlowStatus.TERMINATED


class _ApplicationNotifier:
    """The visit's way to tell the application that asked for it how the visit ended."""

    def __init__(self, holder: _ClientHolder, flows: "AdoptionFlows") -> None:
        self._holder = holder
        self._flows = flows

    async def report_visit_outcome(self, outcome: VisitOutcome) -> None:
        try:
            await self._holder.get().invoke_rpc(
                self._flows.application.record_visit_outcome,
                application_flow_id(outcome.application_number),
                outcome,
            )
        except FlowNotActiveOrNotFoundError:
            pass  # the application already closed (for example, withdrawn): nothing to tell


class AdoptionFlows:
    def __init__(self, visit_service: VisitService) -> None:
        holder = _ClientHolder()
        self.holder = holder
        self.application = AdoptionApplicationFlow(_VisitGateway(holder, self))
        self.home_visit = HomeVisitFlow(visit_service, _ApplicationNotifier(holder, self))


@dataclass
class AdoptionApp:
    flows: AdoptionFlows
    client: AsyncClient


@asynccontextmanager
async def run_adoption_app(
    server_address: str,
    blob_cache_dir: str,
    visit_service: VisitService | None = None,
) -> AsyncIterator[AdoptionApp]:
    flows = AdoptionFlows(visit_service or FixedVisitService())
    cache = open_blob_cache(BlobCacheConfig(blob_cache_dir, 1 << 28))
    registry = Registry([flows.application, flows.home_visit], allow_async_handlers=True)
    worker = AsyncWorker(registry, cache, WorkerOptions(server_address=server_address))
    client = AsyncClient(registry, cache, ClientOptions(server_address=server_address))
    flows.holder.client = client
    worker_task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        yield AdoptionApp(flows, client)
    finally:
        await worker.close()
        await worker_task
        await client.close()
        cache.close()
