"""Minimal controller: starts the process, triggers user actions, reads state."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    AsyncClient,
    AsyncWorker,
    BlobCacheConfig,
    ClientOptions,
    LongPollTimeoutError,
    PullWorkerOptions,
    Registry,
    WorkerOptions,
    open_blob_cache,
)

from visa_app.process import (
    APPLICATION_STATUS,
    CASE_NUMBER,
    CHECK_REVISION,
    CHECK_STATUS,
    CHECK_STATUS_CHANGES,
    PICKUP_SLOT,
    ApplicationRequest,
    CheckStatusEvent,
    PickupSlotChoice,
    VisaApplicationFlow,
    flow_id_for,
    start_options,
)
from visa_app.services import ConsulatePortal, Notifier


@dataclass(frozen=True)
class ApplicationState:
    application_status: str
    check_status: str
    check_revision: int
    case_number: str | None
    pickup_slot: str | None


class VisaController:
    def __init__(self, server_address: str, portal: ConsulatePortal, notifier: Notifier,
                 poll_interval: timedelta = timedelta(seconds=30)) -> None:
        self.flow = VisaApplicationFlow(portal, notifier, poll_interval)
        self._registry = Registry([self.flow], allow_async_handlers=True)
        self._cache = open_blob_cache(BlobCacheConfig(".dex-blob-cache", 1 << 28))
        self._worker = AsyncWorker(
            self._registry, self._cache,
            WorkerOptions(server_address=server_address, pull=PullWorkerOptions(max_concurrent_tasks=8)),
        )
        self.client = AsyncClient(self._registry, self._cache, ClientOptions(server_address=server_address))
        self._worker_task: asyncio.Task[None] | None = None

    async def open(self) -> None:
        self._worker_task = asyncio.create_task(self._worker.start())
        await self._worker.wait_pull_registered(timeout=30)

    async def close(self) -> None:
        await self._worker.close()
        if self._worker_task is not None:
            await self._worker_task
        await self.client.close()
        self._cache.close()

    # ---- start ----

    async def start_application(self, request: ApplicationRequest) -> str:
        """Start the process; a repeated call for the same application is the same start."""
        flow_id = flow_id_for(request.application_number)
        await self.client.start_flow(self.flow, flow_id, request, start_options(request))
        return flow_id

    # ---- user action ----

    async def choose_pickup_slot(self, application_number: str, slot: str) -> str:
        return await self.client.invoke_rpc(
            self.flow.choose_pickup_slot, flow_id_for(application_number), PickupSlotChoice(slot)
        )

    # ---- reads ----

    async def get_state(self, application_number: str) -> ApplicationState:
        values = await self.client.get_attributes(
            flow_id_for(application_number),
            APPLICATION_STATUS, CHECK_STATUS, CHECK_REVISION, CASE_NUMBER, PICKUP_SLOT,
        )
        return ApplicationState(
            application_status=values.get(APPLICATION_STATUS, ""),
            check_status=values.get(CHECK_STATUS, ""),
            check_revision=values.get(CHECK_REVISION, 0),
            case_number=values.get(CASE_NUMBER),
            pickup_slot=values.get(PICKUP_SLOT),
        )

    async def watch_check_status(self, application_number: str) -> AsyncIterator[CheckStatusEvent]:
        """Current check status first, then every later change as it happens.

        The durable Attributes give the current status to anyone opening the
        screen. The Stream pushes later changes; it is best effort, so each idle
        long poll re-reads the Attributes and emits a change the Stream lost.
        """
        flow_id = flow_id_for(application_number)
        state = await self.get_state(application_number)
        seen = state.check_revision
        yield CheckStatusEvent(seen, state.check_status)
        token = ""
        while True:
            try:
                message = await self.client.read_stream(
                    flow_id, CHECK_STATUS_CHANGES, token, timedelta(seconds=20)
                )
            except LongPollTimeoutError:
                state = await self.get_state(application_number)
                if state.check_revision > seen:
                    seen = state.check_revision
                    yield CheckStatusEvent(seen, state.check_status)
                continue
            token = message.resume_token
            if message.value.revision > seen:  # skips replays older than the snapshot
                seen = message.value.revision
                yield message.value
