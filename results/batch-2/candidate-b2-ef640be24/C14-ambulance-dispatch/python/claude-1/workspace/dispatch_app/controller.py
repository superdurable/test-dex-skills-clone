"""Minimal controller: starts the process, triggers every user action, reads its state."""
from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from datetime import timedelta

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, FlowAlreadyStartedError,
    FlowResult, IdReusePolicy, PullWorkerOptions, Registry, StartFlowOptions, WorkerOptions,
    open_blob_cache,
)

from .flow import (
    DISPATCHED, LOCATION, STATUS, AmbulanceDispatchFlow, DispatchedCrew, IncidentRequest, Location,
)
from .services import DispatchService, GeocodingService, RosteringService, StationDirectory


@dataclass(frozen=True)
class IncidentView:
    """What dispatchers see."""
    status: str
    location: Location | None
    located_by: str | None
    dispatched_crews: list[DispatchedCrew] = field(default_factory=list)


class DispatchController:
    def __init__(self, server_address: str, cache_dir: str = ".dex-blob-cache") -> None:
        self.geocoding = GeocodingService()
        self.rostering = RosteringService()
        self.dispatching = DispatchService(timeout_after_dispatch=True)
        self.flow = AmbulanceDispatchFlow(
            self.geocoding, StationDirectory(), self.rostering, self.dispatching
        )
        registry = Registry([self.flow], allow_async_handlers=True)
        self._cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
        self._worker = AsyncWorker(
            registry, self._cache,
            WorkerOptions(server_address=server_address, pull=PullWorkerOptions(max_concurrent_tasks=16)),
        )
        self._client = AsyncClient(registry, self._cache, ClientOptions(server_address=server_address))
        self._worker_task: asyncio.Task[None] | None = None

    async def start(self) -> None:
        self._worker_task = asyncio.create_task(self._worker.start())
        await self._worker.wait_pull_registered(timeout=30)

    async def close(self) -> None:
        await self._worker.close()
        if self._worker_task:
            await self._worker_task
        await self._client.close()
        self._cache.close()

    @staticmethod
    def flow_id(incident_number: str) -> str:
        return f"incident-{incident_number}"

    async def report_incident(self, incident_number: str, address: str) -> str:
        """User action: a call-taker submits an incident. Safe to repeat for the same incident."""
        options = StartFlowOptions(
            request_id=f"report-{incident_number}",
            ignore_already_started=True,
            id_reuse_policy=IdReusePolicy.DISALLOW,
        )
        try:
            return await self._client.start_flow(
                self.flow, self.flow_id(incident_number), IncidentRequest(incident_number, address), options
            )
        except FlowAlreadyStartedError:
            raise ValueError(f"incident {incident_number} was already reported with other details") from None

    async def get_incident(self, incident_number: str) -> IncidentView:
        """Read what dispatchers need: location, which provider found it, crews dispatched."""
        values = await self._client.get_attributes(
            self.flow_id(incident_number), STATUS, LOCATION, DISPATCHED
        )
        location = values.get(LOCATION)
        return IncidentView(
            status=values.get(STATUS, ""),
            location=location,
            located_by=location.provider if location else None,
            dispatched_crews=values.get(DISPATCHED, []) or [],
        )

    async def wait_until_finished(self, incident_number: str, timeout_seconds: float = 60) -> FlowResult:
        return await self._client.wait_for_flow(
            self.flow_id(incident_number), timedelta(seconds=timeout_seconds)
        )
