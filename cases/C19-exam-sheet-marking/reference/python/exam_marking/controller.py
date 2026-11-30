"""A minimal controller: open a marking session, send sheets from stations, read the counts."""

from __future__ import annotations

import os
from typing import Literal

from dex import (
    BlobCacheConfig,
    Client,
    ClientOptions,
    FlowAlreadyStartedError,
    FlowClosingError,
    FlowNotActiveOrNotFoundError,
    FlowNotFoundError,
    Registry,
    RpcLockConflictError,
    open_blob_cache,
)

from exam_marking.grade_sheet_flow import GradeSheetFlow
from exam_marking.marking_session_flow import (
    MAX_WAITING_SHEETS,
    MarkingSessionFlow,
    MarkingSessionStart,
    SessionCounts,
    sheets_graded,
    sheets_grading_failed,
    sheets_in_grading,
)
from exam_marking.scoring_service import ExamSheet, ScoringService

# What a scanning station is told about a sheet it sent.
SheetDelivery = Literal["accepted", "send_again_later", "session_ended"]

SESSION_ENDED_ERRORS = (FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowClosingError)


def marking_session_flow_id(session_number: str) -> str:
    return f"marking-session-{session_number}"


class MarkingSessionController:
    def __init__(self, client: Client, flow: MarkingSessionFlow) -> None:
        self.client = client
        self.flow = flow

    def open_session(self, session_number: str, first_batch: list[ExamSheet]) -> str:
        """Opens one session per session number with its first batch; a repeat opens nothing new."""
        if not 1 <= len(first_batch) <= MAX_WAITING_SHEETS:
            raise ValueError(f"a first batch has 1 to {MAX_WAITING_SHEETS} sheets")
        flow_id = marking_session_flow_id(session_number)
        try:
            # The default ID reuse policy never starts a second run for an ended session.
            self.client.start_flow(
                self.flow, flow_id, MarkingSessionStart(session_number, first_batch)
            )
        except FlowAlreadyStartedError:
            pass
        return flow_id

    def send_sheet(self, session_number: str, sheet: ExamSheet) -> SheetDelivery:
        """Sends one sheet from a station and tells the station what happened to it."""
        try:
            accepted = self.client.invoke_rpc(
                self.flow.send_sheet, marking_session_flow_id(session_number), sheet
            )
        except SESSION_ENDED_ERRORS:
            return "session_ended"
        except RpcLockConflictError:
            # Another send held the session's lock; nothing was queued, so the station sends again.
            return "send_again_later"
        return "accepted" if accepted else "send_again_later"

    def read_counts(self, session_number: str) -> SessionCounts:
        """Reads graded, being graded, and waiting counts; an ended session has nothing waiting."""
        flow_id = marking_session_flow_id(session_number)
        try:
            return self.client.invoke_rpc(self.flow.describe_session, flow_id)
        except SESSION_ENDED_ERRORS:
            pass
        values = self.client.get_attributes(
            flow_id, sheets_graded, sheets_grading_failed, sheets_in_grading
        )
        return SessionCounts(
            graded=values.get(sheets_graded, 0),
            grading_failed=values.get(sheets_grading_failed, 0),
            in_grading=values.get(sheets_in_grading, 0),
            waiting=0,
        )


def new_marking_session_controller(
    server_address: str = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801"),
) -> MarkingSessionController:
    grade_sheet_flow = GradeSheetFlow(ScoringService())
    flow = MarkingSessionFlow(grade_sheet_flow)
    cache = open_blob_cache(
        BlobCacheConfig(directory=".dex-blob-cache/marking-sessions", max_bytes=1 << 28)
    )
    client = Client(
        Registry([grade_sheet_flow, flow]), cache, ClientOptions(server_address=server_address)
    )
    return MarkingSessionController(client, flow)


def run_marking_session_demo() -> None:
    """Demo: open a session, send a burst, print what each station is told, read the counts."""
    controller = new_marking_session_controller()

    def sheet(sheet_id: str) -> ExamSheet:
        return ExamSheet(sheet_id, f"cand-{sheet_id}", "station-1")

    controller.open_session("2026-06-A", [sheet("s1"), sheet("s2"), sheet("s3")])
    for sheet_id in ("s4", "s5"):
        print(sheet_id, controller.send_sheet("2026-06-A", sheet(sheet_id)))
    print(controller.read_counts("2026-06-A"))


if __name__ == "__main__":
    run_marking_session_demo()
