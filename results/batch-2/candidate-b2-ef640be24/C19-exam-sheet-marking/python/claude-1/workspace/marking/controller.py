"""Minimal controller: runs the Worker and exposes every user action and read."""

import asyncio
from dataclasses import dataclass
from enum import Enum

from dex import (
    AsyncClient,
    AsyncWorker,
    BlobCacheConfig,
    ClientOptions,
    FlowAlreadyStartedError,
    FlowClosingError,
    FlowNotActiveOrNotFoundError,
    FlowNotFoundError,
    FlowStatus,
    IdReusePolicy,
    PullWorkerOptions,
    Registry,
    RPCInvokeOptions,
    StartFlowOptions,
    WorkerOptions,
    open_blob_cache,
)

from .gateway import DexGateway, retry_on_lock_conflict
from .grading_flow import (
    GRADING_STATUS,
    SHEET_SCORE,
    ScoringService,
    SheetGradingFlow,
)
from .session_flow import (
    MAX_WAITING_SHEETS,
    BatchReceipt,
    MarkingSessionFlow,
    SessionCounts,
    SessionStart,
    SheetBatch,
    SheetScan,
    grading_number_for,
)


class SubmitOutcome(Enum):
    ACCEPTED = "accepted"
    SEND_AGAIN_LATER = "send_again_later"  # session full or busy; nothing (more) was taken
    SESSION_ENDED = "session_ended"  # refused: the session has ended
    UNKNOWN_SESSION = "unknown_session"


@dataclass(frozen=True)
class SubmitResult:
    outcome: SubmitOutcome
    accepted_sheet_ids: list[str]
    send_again_later_sheet_ids: list[str]


@dataclass(frozen=True)
class SessionView:
    counts: SessionCounts
    ended: bool


@dataclass(frozen=True)
class GradingView:
    grading_number: str
    status: str
    score: int | None


class SessionAlreadyExistsError(Exception):
    pass


class MarkingController:
    def __init__(self, scoring: ScoringService, server_address: str = "localhost:8801") -> None:
        self._server_address = server_address
        gateway = DexGateway()
        self._session_flow = MarkingSessionFlow(gateway)
        self._grading_flow = SheetGradingFlow(scoring, gateway)
        self._gateway = gateway
        self._registry = Registry([self._session_flow, self._grading_flow], allow_async_handlers=True)
        self._cache = open_blob_cache(BlobCacheConfig(".dex-blob-cache", 1 << 28))
        self._worker = AsyncWorker(
            self._registry,
            self._cache,
            WorkerOptions(
                server_address=server_address,
                pull=PullWorkerOptions(max_concurrent_tasks=32),
            ),
        )
        self._client = AsyncClient(
            self._registry, self._cache, ClientOptions(server_address=server_address)
        )
        gateway.bind(self._client, self._session_flow, self._grading_flow)
        self._worker_task: asyncio.Task[None] | None = None

    async def start(self) -> None:
        """Start the process: the Worker for both Flows, and the Client."""
        self._worker_task = asyncio.create_task(self._worker.start())
        await self._worker.wait_pull_registered(timeout=30)

    async def stop(self) -> None:
        await self._worker.close()
        if self._worker_task is not None:
            await self._worker_task
        await self._client.close()
        self._cache.close()

    # --- user actions -------------------------------------------------

    async def start_session(self, session_number: str, first_sheets: list[SheetScan]) -> None:
        """Open a marking session with the first batch from the scanning stations."""
        if len(first_sheets) > MAX_WAITING_SHEETS:
            raise ValueError(f"the first batch may hold at most {MAX_WAITING_SHEETS} sheets")
        try:
            await self._client.start_flow(
                self._session_flow,
                session_number,
                SessionStart(session_number, first_sheets),
                StartFlowOptions(
                    request_id=f"open-{session_number}",
                    ignore_already_started=True,
                    id_reuse_policy=IdReusePolicy.DISALLOW,
                ),
            )
        except FlowAlreadyStartedError as error:
            raise SessionAlreadyExistsError(session_number) from error

    async def submit_sheets(self, session_number: str, sheets: list[SheetScan]) -> SubmitResult:
        """A scanning station sends a burst of sheets to a session."""
        batch_id = ",".join(sheet.sheet_id for sheet in sheets)
        try:
            receipt: BatchReceipt | None = await retry_on_lock_conflict(
                lambda: self._client.invoke_rpc(
                    self._session_flow.accept_sheets,
                    session_number,
                    SheetBatch(sheets),
                    options=RPCInvokeOptions(request_id=f"submit-{session_number}-{batch_id}"),
                )
            )
        except FlowNotFoundError:
            return SubmitResult(SubmitOutcome.UNKNOWN_SESSION, [], [s.sheet_id for s in sheets])
        except (FlowNotActiveOrNotFoundError, FlowClosingError):
            return SubmitResult(SubmitOutcome.SESSION_ENDED, [], [s.sheet_id for s in sheets])
        if receipt is None:  # lock contention persisted: nothing was accepted
            return SubmitResult(SubmitOutcome.SEND_AGAIN_LATER, [], [s.sheet_id for s in sheets])
        outcome = (
            SubmitOutcome.SEND_AGAIN_LATER
            if receipt.send_again_later_sheet_ids
            else SubmitOutcome.ACCEPTED
        )
        return SubmitResult(outcome, receipt.accepted_sheet_ids, receipt.send_again_later_sheet_ids)

    # --- reads --------------------------------------------------------

    async def get_session(self, session_number: str) -> SessionView:
        """Graded, being graded, and waiting counts. Works after the session ended."""
        counts = await self._client.invoke_rpc(self._session_flow.get_session_counts, session_number)
        info = await self._client.describe_flow(session_number)
        return SessionView(counts, info.status is not FlowStatus.RUNNING)

    async def get_grading(self, grading_number: str) -> GradingView:
        """Look a sheet's grading job up by its grading number."""
        values = await self._client.get_attributes(grading_number, GRADING_STATUS, SHEET_SCORE)
        score = values.get(SHEET_SCORE)
        status = values.get(GRADING_STATUS, "UNKNOWN")
        return GradingView(grading_number, status, score)

    @staticmethod
    def grading_number(session_number: str, sheet_id: str) -> str:
        return grading_number_for(session_number, sheet_id)
