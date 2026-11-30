"""Wiring between the two Flows: starts grading jobs and reports results back to sessions."""

import asyncio

from dex import (
    AsyncClient,
    FlowNotActiveOrNotFoundError,
    FlowNotFoundError,
    IdReusePolicy,
    RPCInvokeOptions,
    RpcLockConflictError,
    StartFlowOptions,
)

from .grading_flow import GradingRequest, SheetGradingFlow
from .session_flow import MarkingSessionFlow, SheetResult


class DexGateway:
    """Implements GradingStarter and SessionReporter. Bound once the Client exists."""

    def __init__(self) -> None:
        self._client: AsyncClient | None = None
        self._session_flow: MarkingSessionFlow | None = None
        self._grading_flow: SheetGradingFlow | None = None

    def bind(
        self, client: AsyncClient, session_flow: MarkingSessionFlow, grading_flow: SheetGradingFlow
    ) -> None:
        self._client = client
        self._session_flow = session_flow
        self._grading_flow = grading_flow

    async def start_grading(
        self, grading_number: str, session_number: str, sheet_id: str, scan_ref: str
    ) -> None:
        assert self._client is not None and self._grading_flow is not None
        # A repeat of the same start (Step retry) attaches to the existing job.
        await self._client.start_flow(
            self._grading_flow,
            grading_number,
            GradingRequest(grading_number, session_number, sheet_id, scan_ref),
            StartFlowOptions(
                request_id=f"start-{grading_number}",
                ignore_already_started=True,
                id_reuse_policy=IdReusePolicy.DISALLOW,
            ),
        )

    async def report_sheet_result(
        self, session_number: str, grading_number: str, graded: bool
    ) -> None:
        assert self._client is not None and self._session_flow is not None
        try:
            await self._client.invoke_rpc(
                self._session_flow.report_sheet_result,
                session_number,
                SheetResult(grading_number, graded),
                options=RPCInvokeOptions(request_id=f"report-{grading_number}"),
            )
        except (FlowNotActiveOrNotFoundError, FlowNotFoundError):
            return  # the session is gone; the grading job keeps its own result
        # RpcLockConflictError cannot happen here (no locks); other errors retry the Step.


async def retry_on_lock_conflict(call, attempts: int = 5):  # type: ignore[no-untyped-def]
    """Bounded backoff for RPCs that take a lock; returns None when contention persists."""
    for attempt in range(attempts):
        try:
            return await call()
        except RpcLockConflictError:
            await asyncio.sleep(0.05 * (attempt + 1))
    return None
