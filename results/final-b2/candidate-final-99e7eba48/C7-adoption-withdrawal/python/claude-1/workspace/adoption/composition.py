"""Wires Flows, Worker and Client; implements the cross-Flow calls through the Client."""
import asyncio
from dataclasses import dataclass

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, FlowAlreadyStartedError,
    FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowStatus,
    IdReusePolicy, PullWorkerOptions, Registry, RPCInvokeOptions, StartFlowOptions,
    StopFlowOptions, WorkerOptions, open_blob_cache,
)

from adoption.application_flow import AdoptionApplicationFlow
from adoption.home_visit_flow import (
    VISIT_DETAIL, VISIT_STATE, HomeVisitFlow, VisitRequest,
)
from adoption.models import (
    STOP_ALREADY_ENDED, STOP_STOPPED, VERDICT_FAILED, VERDICT_PASSED, VisitReading,
    VisitReport,
)
from adoption.services import FixedVisitService, VisitService

_GONE = (FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowClosingError)


class ClientHolder:
    """The Client needs the Registry, which needs the Flows, which need the Client."""

    def __init__(self) -> None:
        self._client: AsyncClient | None = None
        self.application_flow: AdoptionApplicationFlow | None = None
        self.visit_flow: HomeVisitFlow | None = None

    @property
    def client(self) -> AsyncClient:
        assert self._client is not None, "application not started"
        return self._client


class DexVisitOperations:
    """Application -> home-visit job."""

    def __init__(self, holder: ClientHolder) -> None:
        self.holder = holder

    async def start_visit(self, request: VisitRequest) -> None:
        assert self.holder.visit_flow is not None
        try:
            await self.holder.client.start_flow(
                self.holder.visit_flow,
                request.visit_number,
                request,
                StartFlowOptions(
                    request_id=f"start-visit:{request.visit_number}",
                    ignore_already_started=True,
                    id_reuse_policy=IdReusePolicy.DISALLOW,
                ),
            )
        except FlowAlreadyStartedError:
            # The number is taken by a visit that is not this request: let the Step retry fail loudly.
            raise

    async def stop_visit(self, visit_number: str) -> str:
        try:
            await self.holder.client.stop_flow(
                visit_number, StopFlowOptions(reason="application withdrawn")
            )
        except _GONE:
            return STOP_ALREADY_ENDED
        return STOP_STOPPED

    async def read_visit(self, visit_number: str) -> VisitReading:
        client = self.holder.client
        try:
            info = await client.describe_flow(visit_number)
            if info.status is FlowStatus.RUNNING:
                return VisitReading(ended=False)
            values = await client.get_attributes(visit_number, VISIT_STATE, VISIT_DETAIL)
        except FlowNotFoundError:
            return VisitReading(ended=False)
        state = values.get(VISIT_STATE, "")
        if state in (VERDICT_PASSED, VERDICT_FAILED):
            return VisitReading(True, state, values.get(VISIT_DETAIL, ""))
        # Closed without a result: stopped by the visit team. The visit did not pass.
        return VisitReading(True, VERDICT_FAILED, f"visit ended without a result ({info.status.value})")


class DexVisitReporter:
    """Home-visit job -> owning application."""

    def __init__(self, holder: ClientHolder) -> None:
        self.holder = holder

    async def report_visit(self, report: VisitReport) -> None:
        assert self.holder.application_flow is not None
        try:
            await self.holder.client.invoke_rpc(
                self.holder.application_flow.record_visit_outcome,
                report.application_number,
                report,
                options=RPCInvokeOptions(request_id=f"report:{report.visit_number}"),
            )
        except _GONE:
            pass  # the application closed (for example withdrawn): nobody to tell


@dataclass
class AdoptionApp:
    registry: Registry
    worker: AsyncWorker
    client: AsyncClient
    application_flow: AdoptionApplicationFlow
    visit_flow: HomeVisitFlow
    _worker_task: "asyncio.Task[None]"
    _cache: object

    async def close(self) -> None:
        await self.worker.close()
        await self._worker_task
        await self.client.close()
        self._cache.close()  # type: ignore[attr-defined]


async def start_app(
    server_address: str = "127.0.0.1:8801",
    blob_cache_dir: str = ".dex-blob-cache",
    visit_service: VisitService | None = None,
) -> AdoptionApp:
    holder = ClientHolder()
    application_flow = AdoptionApplicationFlow(DexVisitOperations(holder))
    visit_flow = HomeVisitFlow(visit_service or FixedVisitService(), DexVisitReporter(holder))
    holder.application_flow, holder.visit_flow = application_flow, visit_flow
    cache = open_blob_cache(BlobCacheConfig(blob_cache_dir, 1 << 28))
    registry = Registry([application_flow, visit_flow], allow_async_handlers=True)
    worker = AsyncWorker(
        registry,
        cache,
        WorkerOptions(server_address=server_address, pull=PullWorkerOptions(max_concurrent_tasks=8)),
    )
    client = AsyncClient(registry, cache, ClientOptions(server_address=server_address))
    holder._client = client
    task = asyncio.create_task(worker.start())
    await worker.wait_pull_registered(timeout=30)
    return AdoptionApp(registry, worker, client, application_flow, visit_flow, task, cache)
