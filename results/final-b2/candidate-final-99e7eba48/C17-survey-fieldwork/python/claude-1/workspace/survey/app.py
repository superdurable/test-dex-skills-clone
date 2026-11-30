"""Composition and the minimal controller."""

import asyncio
import tempfile
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    AsyncClient,
    AsyncWorker,
    BlobCacheConfig,
    ClientOptions,
    FlowNotActiveOrNotFoundError,
    IdReusePolicy,
    PullWorkerOptions,
    RPCInvokeOptions,
    Registry,
    StartFlowOptions,
    StopFlowOptions,
    StopType,
    WorkerOptions,
    open_blob_cache,
)

from survey.fieldwork_flow import (
    FIELDWORK_OUTCOME,
    FieldworkFlow,
    FieldworkOutcome,
    FieldworkRequest,
    retry_fieldwork,
    start_fieldwork,
)
from survey.services import PanelService
from survey.study_flow import (
    STUDY_PROGRESS,
    STUDY_REPORT,
    ClientRef,
    FieldworkGateway,
    StudyFlow,
    StudyProgress,
    StudyReport,
    StudyRequest,
)


def study_flow_id(study_number: str) -> str:
    return f"study-{study_number}"


class SurveyApp:
    """Owns the Worker and Client; its methods are the user actions and reads."""

    def __init__(self, server_address: str, panels: PanelService | None = None) -> None:
        ref = ClientRef()
        self._ref = ref
        gateway = FieldworkGateway(ref)

        async def start_one(request: FieldworkRequest) -> None:
            await start_fieldwork(ref.client, self.fieldwork_flow, request)

        async def report_to_study(study_number: str, outcome: FieldworkOutcome) -> None:
            # Stable request ID: a repeated report changes nothing. A closed study ends the attempts.
            try:
                await ref.client.invoke_rpc(
                    self.study_flow.record_fieldwork_outcome,
                    study_flow_id(study_number),
                    outcome,
                    options=RPCInvokeOptions(request_id=f"report:{outcome.fieldwork_number}"),
                )
            except FlowNotActiveOrNotFoundError:
                return

        self.fieldwork_flow = FieldworkFlow(panels or PanelService(), report_to_study)
        self.study_flow = StudyFlow(start_one, gateway.reconcile, gateway.stop_for_quorum)
        self._registry = Registry([self.study_flow, self.fieldwork_flow], allow_async_handlers=True)
        self._server_address = server_address
        self._retries: dict[str, int] = {}

    async def start(self) -> None:
        self._cache_dir = tempfile.TemporaryDirectory()
        self._cache = open_blob_cache(BlobCacheConfig(self._cache_dir.name, 1 << 28))
        self._worker = AsyncWorker(
            self._registry,
            self._cache,
            WorkerOptions(
                server_address=self._server_address,
                pull=PullWorkerOptions(max_concurrent_tasks=32),
            ),
        )
        self.client = AsyncClient(
            self._registry, self._cache, ClientOptions(server_address=self._server_address)
        )
        self._ref.client = self.client
        self._worker_task = asyncio.create_task(self._worker.start())
        await self._worker.wait_pull_registered(timeout=30)

    async def close(self) -> None:
        await self._worker.close()
        await self._worker_task
        await self.client.close()
        self._cache.close()
        self._cache_dir.cleanup()

    # ---- study actions and reads -------------------------------------------------------------

    async def start_study(self, request: StudyRequest) -> str:
        """Start a study; the Flow validates the kind and panel list itself."""
        options = StartFlowOptions(
            request_id=f"start-study-{request.study_number}",
            ignore_already_started=True,
            id_reuse_policy=IdReusePolicy.DISALLOW,
        )
        return await self.client.start_flow(
            self.study_flow, study_flow_id(request.study_number), request, options
        )

    async def get_study_progress(self, study_number: str) -> StudyProgress | None:
        values = await self.client.get_attributes(study_flow_id(study_number), STUDY_PROGRESS)
        return values.get(STUDY_PROGRESS)

    async def get_study_report(self, study_number: str) -> StudyReport | None:
        """What researchers read; None until the study has closed."""
        values = await self.client.get_attributes(study_flow_id(study_number), STUDY_REPORT)
        return values.get(STUDY_REPORT)

    async def wait_for_study(self, study_number: str, timeout: timedelta) -> StudyReport | None:
        await self.client.wait_for_flow(study_flow_id(study_number), timeout)
        return await self.get_study_report(study_number)

    # ---- fieldwork actions and reads (fieldwork team, other teams) ---------------------------

    async def start_fieldwork_directly(self, request: FieldworkRequest) -> str:
        return await start_fieldwork(self.client, self.fieldwork_flow, request)

    async def get_fieldwork_outcome(self, fieldwork_number: str) -> FieldworkOutcome | None:
        values = await self.client.get_attributes(fieldwork_number, FIELDWORK_OUTCOME)
        return values.get(FIELDWORK_OUTCOME)

    async def stop_fieldwork(self, fieldwork_number: str) -> None:
        await self.client.stop_flow(
            fieldwork_number, StopFlowOptions(type=StopType.CANCEL, reason="stopped by fieldwork team")
        )

    async def retry_fieldwork(self, request: FieldworkRequest) -> str:
        attempt = self._retries.get(request.fieldwork_number, 0) + 1
        self._retries[request.fieldwork_number] = attempt
        return await retry_fieldwork(self.client, self.fieldwork_flow, request, attempt)
