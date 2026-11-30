"""Minimal controller: starts the process, triggers every user action, reads state.

Run a demo with:  uv run python -m marking.controller <dex-server-address>
"""
import asyncio
import random
import sys
from datetime import timedelta

from dex import (
    AsyncClient, FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError,
    FlowNotFoundError, FlowStatus, IdReusePolicy, LongPollTimeoutError, RpcLockConflictError, StartFlowOptions,
)

from marking.app import Application, run_application
from marking.grading_flow import SHEET_GRADE
from marking.models import (
    SESSION_ENDED, SessionCounts, SessionStart, SessionState, Sheet, SheetGrade,
    grading_number, session_flow_id,
)
from marking.session_flow import STATE

UNKNOWN_SESSION = "UNKNOWN_SESSION"
SESSION_EXISTS = "SESSION_EXISTS"
SUBMIT_ATTEMPTS = 40


class MarkingController:
    def __init__(self, app: Application) -> None:
        self.client: AsyncClient = app.client
        self.session_flow = app.gateway.session_flow

    async def start_session(self, session_number: str, first_batch: list[Sheet]) -> str:
        """Open a session with its first batch. Returns the run ID, or SESSION_EXISTS."""
        try:
            return await self.client.start_flow(
                self.session_flow,
                session_flow_id(session_number),
                SessionStart(session_number, first_batch),
                StartFlowOptions(
                    request_id=f"open-{session_number}",
                    ignore_already_started=True,
                    id_reuse_policy=IdReusePolicy.DISALLOW,
                ),
            )
        except FlowAlreadyStartedError:
            return SESSION_EXISTS

    async def submit_sheet(self, session_number: str, sheet: Sheet) -> str:
        """A station sends a sheet: ACCEPTED, SESSION_FULL (retry later), SESSION_ENDED."""
        flow_id = session_flow_id(session_number)
        for attempt in range(SUBMIT_ATTEMPTS):
            try:
                return await self.client.invoke_rpc(self.session_flow.submit_sheet, flow_id, sheet)
            except RpcLockConflictError:
                # jittered backoff: the session's counters are one hot lock
                await asyncio.sleep(random.uniform(0.02, 0.05 * (attempt + 2)))
            except (FlowNotActiveOrNotFoundError, FlowClosingError):
                return SESSION_ENDED
            except FlowNotFoundError:
                return UNKNOWN_SESSION
        return "SESSION_BUSY"  # station should send again

    async def submit_burst(self, session_number: str, sheets: list[Sheet]) -> list[str]:
        return list(await asyncio.gather(*(self.submit_sheet(session_number, s) for s in sheets)))

    async def get_session_counts(self, session_number: str) -> SessionCounts | None:
        flow_id = session_flow_id(session_number)
        try:
            values = await self.client.get_attributes(flow_id, STATE)
            info = await self.client.describe_flow(flow_id)
        except FlowNotFoundError:
            return None
        state = values.get(STATE) or SessionState()
        return SessionCounts(
            session_number, state.graded, len(state.in_flight), state.waiting, state.failed,
            info.status == FlowStatus.RUNNING,
        )

    async def get_sheet_grade(self, session_number: str, sheet_id: str) -> SheetGrade | None:
        try:
            values = await self.client.get_attributes(
                grading_number(session_number, sheet_id), SHEET_GRADE
            )
        except FlowNotFoundError:
            return None
        return values.get(SHEET_GRADE)

    async def wait_for_session_end(self, session_number: str, timeout: timedelta) -> FlowStatus:
        """Wait (bounded) for the session to end; long polls are renewed until the deadline."""
        loop = asyncio.get_running_loop()
        deadline = loop.time() + timeout.total_seconds()
        while True:
            remaining = deadline - loop.time()
            if remaining <= 0:
                raise TimeoutError(f"session {session_number} still open")
            try:
                result = await self.client.wait_for_flow(
                    session_flow_id(session_number), timedelta(seconds=min(remaining, 30))
                )
                return result.status
            except LongPollTimeoutError:
                continue


async def _demo(address: str) -> None:
    async with run_application(address) as app:
        controller = MarkingController(app)
        sheets = [Sheet(f"s{i}", "station-1", f"img-{i}") for i in range(25)]
        await controller.start_session("demo-1", sheets[:5])
        print(await controller.submit_burst("demo-1", sheets[5:]))
        print(await controller.get_session_counts("demo-1"))
        print(await controller.wait_for_session_end("demo-1", timedelta(seconds=60)))
        print(await controller.get_session_counts("demo-1"))
        print(await controller.submit_sheet("demo-1", Sheet("late", "station-2", "img")))


if __name__ == "__main__":
    asyncio.run(_demo(sys.argv[1]))
