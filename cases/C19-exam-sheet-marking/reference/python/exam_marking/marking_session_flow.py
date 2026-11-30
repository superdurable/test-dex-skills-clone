"""MarkingSessionFlow: grade a session's sheets 10 at a time and end when nothing is left."""

from __future__ import annotations

from dataclasses import dataclass, field

from dex import (
    Attribute,
    Channel,
    Context,
    Flow,
    FlowStatus,
    PersistenceSchema,
    RPCResult,
    Step,
    StepDecision,
    StepList,
    StepMovement,
    StepOptions,
    SubFlow,
    Wait,
    force_complete_if_channels_empty,
    go_to,
    go_to_many,
    rpc,
)

from exam_marking.grade_sheet_flow import GradeSheetFlow
from exam_marking.scoring_service import ExamSheet

# The scoring license allows this many gradings of one session at the same time.
GRADING_LICENSE_LIMIT = 10
MAX_WAITING_SHEETS = 2_000


@dataclass(frozen=True)
class MarkingSessionStart:
    session_number: str = field(metadata={"dex_json_name": "sessionNumber"})
    first_batch: list[ExamSheet] = field(
        default_factory=list, metadata={"dex_json_name": "firstBatch"}
    )


@dataclass(frozen=True)
class SessionCounts:
    graded: int
    grading_failed: int = field(metadata={"dex_json_name": "gradingFailed"})
    in_grading: int = field(metadata={"dex_json_name": "inGrading"})
    waiting: int


# Only TakeNextSheet consumes this Channel.
waiting_sheets = Channel("waitingSheets", ExamSheet)
# Changed only under its own lock, by TakeNextSheet (+1) and GradeSheet (-1).
sheets_in_grading = Attribute("sheetsInGrading", int)
sheets_graded = Attribute("sheetsGraded", int)
sheets_grading_failed = Attribute("sheetsGradingFailed", int)
# Locked by the first Step and every send, so the waiting check and the publish never interleave.
sheets_accepted = Attribute("sheetsAccepted", int)


def read_sheets_accepted(context: Context) -> int:
    try:
        return sheets_accepted.get(context)
    except KeyError:
        return 0


def counter_locks() -> StepOptions:
    return StepOptions(
        execute_lock_attributes=(
            sheets_in_grading.lock(),
            sheets_graded.lock(),
            sheets_grading_failed.lock(),
        )
    )


# dex:group group-id:open group-label:"Open session"
# dex:explanation text:"Queue the first batch and start the 10 grading workers."
class OpenMarkingSession(Step[MarkingSessionStart]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(sheets_accepted.lock(),))

    def execute(self, context: Context, start: MarkingSessionStart) -> StepDecision:
        sheets_in_grading.set(context, 0)
        sheets_graded.set(context, 0)
        sheets_grading_failed.set(context, 0)
        for sheet in start.first_batch:
            waiting_sheets.publish(context, sheet)
        sheets_accepted.set(context, read_sheets_accepted(context) + len(start.first_batch))
        if not start.first_batch:
            # The controller never starts an empty session; a sheet sent before this Step still keeps it open.
            return force_complete_if_channels_empty(
                None, StepMovement.of(StartGradingWorkers, None), waiting_sheets
            )
        return go_to(StartGradingWorkers, None)


# dex:group group-id:open group-label:"Open session"
# dex:explanation text:"Start the 10 grading workers."
class StartGradingWorkers(Step[None]):
    def execute(self, context: Context, input: None) -> StepDecision:
        return go_to_many(
            *(StepMovement.of(TakeNextSheet, None) for _ in range(GRADING_LICENSE_LIMIT))
        )


# dex:group group-id:workers group-label:"Grading workers"
# dex:explanation text:"Take the next waiting sheet and count it as being graded."
class TakeNextSheet(Step[None]):
    def get_step_options(self) -> StepOptions:
        return counter_locks()

    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(waiting_sheets.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        sheet = waiting_sheets.results(context)[0]
        sheets_in_grading.set(context, (sheets_in_grading.get(context) or 0) + 1)
        return go_to(GradeSheet, sheet)


# dex:group group-id:workers group-label:"Grading workers"
# dex:explanation text:"Run the sheet's grading job, count the result, and end the session when idle."
class GradeSheet(Step[ExamSheet]):
    def __init__(self, grade_sheet_flow: GradeSheetFlow) -> None:
        self.grade_sheet_flow = grade_sheet_flow

    def get_step_options(self) -> StepOptions:
        return counter_locks()

    def wait_for(self, context: Context, sheet: ExamSheet) -> Wait:
        return Wait.until(SubFlow.run(self.grade_sheet_flow, sheet))

    def execute(self, context: Context, sheet: ExamSheet) -> StepDecision:
        if SubFlow.get_condition_results(context).status == FlowStatus.COMPLETED:
            sheets_graded.set(context, (sheets_graded.get(context) or 0) + 1)
        else:
            # Markers regrade a failed sheet by its grading number, the child Flow ID.
            sheets_grading_failed.set(context, (sheets_grading_failed.get(context) or 0) + 1)
        in_grading = (sheets_in_grading.get(context) or 0) - 1
        sheets_in_grading.set(context, in_grading)
        if in_grading == 0:
            # Atomic: a sheet accepted at this moment keeps the session open and is graded.
            return force_complete_if_channels_empty(
                None, StepMovement.of(TakeNextSheet, None), waiting_sheets
            )
        return go_to(TakeNextSheet, None)


class MarkingSessionFlow(Flow[MarkingSessionStart]):
    def __init__(self, grade_sheet_flow: GradeSheetFlow) -> None:
        self.open_marking_session = OpenMarkingSession()
        self.start_grading_workers = StartGradingWorkers()
        self.take_next_sheet = TakeNextSheet()
        self.grade_sheet = GradeSheet(grade_sheet_flow)

    def get_steps(self) -> StepList[MarkingSessionStart]:
        return StepList.start_step(self.open_marking_session).other_steps(
            self.start_grading_workers, self.take_next_sheet, self.grade_sheet
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            waiting_sheets, sheets_in_grading, sheets_graded, sheets_grading_failed, sheets_accepted
        )

    @rpc(lock_attributes=(sheets_accepted.lock(),))
    def send_sheet(self, context: Context, sheet: ExamSheet) -> RPCResult[bool]:
        """Accepts a sheet from a scanning station; returns False when the session is full.

        The lock serializes concurrent sends, so the waiting list never passes 2,000."""
        if waiting_sheets.size(context) >= MAX_WAITING_SHEETS:
            return RPCResult(False)
        waiting_sheets.publish(context, sheet)
        sheets_accepted.set(context, read_sheets_accepted(context) + 1)
        return RPCResult(True)

    @rpc
    def describe_session(self, context: Context) -> RPCResult[SessionCounts]:
        """Returns how many sheets are graded, being graded, and waiting."""
        return RPCResult(
            SessionCounts(
                graded=sheets_graded.get(context) or 0,
                grading_failed=sheets_grading_failed.get(context) or 0,
                in_grading=sheets_in_grading.get(context) or 0,
                waiting=waiting_sheets.size(context),
            )
        )
