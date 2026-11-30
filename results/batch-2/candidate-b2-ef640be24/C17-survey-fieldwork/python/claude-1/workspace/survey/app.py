"""Composition: one Registry shared by the Worker and the Client."""

import asyncio
import tempfile
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, Registry, WorkerOptions,
    open_blob_cache,
)

from .fieldwork_flow import FieldworkFlow
from .gateway import Gateway
from .services import PanelService
from .study_flow import StudyFlow


@dataclass(frozen=True)
class SurveyApp:
    client: AsyncClient
    study_flow: StudyFlow
    fieldwork_flow: FieldworkFlow


@asynccontextmanager
async def running_app(
    server_address: str = "localhost:8801", panel_service: PanelService | None = None
) -> AsyncIterator[SurveyApp]:
    """Start the Worker and the Client; stop them in order on exit."""
    gateway = Gateway()
    study_flow = StudyFlow(gateway)
    fieldwork_flow = FieldworkFlow(gateway, panel_service or PanelService())
    registry = Registry([study_flow, fieldwork_flow], allow_async_handlers=True)
    with tempfile.TemporaryDirectory(prefix="survey-blobs-") as cache_dir:
        cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
        worker = AsyncWorker(registry, cache, WorkerOptions(server_address=server_address))
        client = AsyncClient(registry, cache, ClientOptions(server_address=server_address))
        gateway.client = client
        gateway.study_flow = study_flow
        gateway.fieldwork_flow = fieldwork_flow
        worker_task = asyncio.create_task(worker.start())
        try:
            await worker.wait_pull_registered(timeout=30)
            yield SurveyApp(client, study_flow, fieldwork_flow)
        finally:
            await worker.close()
            await worker_task
            await client.close()
            cache.close()
