"""One sheet's grading job. Its Flow ID is the grading number."""

from dataclasses import dataclass
from datetime import timedelta
from typing import Protocol

from dex import (
    AsyncContext,
    Attribute,
    Context,
    Flow,
    PersistenceSchema,
    RetryPolicy,
    Step,
    StepDecision,
    StepList,
    StepOptions,
    go_to,
    graceful_complete,
)


class ScoringService(Protocol):
    """External scoring service. Idempotent for one idempotency key."""

    async def score_sheet(self, scan_ref: str, idempotency_key: str) -> int: ...


class SessionReporter(Protocol):
    """Tells the owning session that a sheet's job ended. Idempotent per grading number."""

    async def report_sheet_result(
        self, session_number: str, grading_number: str, graded: bool
    ) -> None: ...


STATUS_GRADING = "GRADING"
STATUS_GRADED = "GRADED"
STATUS_FAILED = "FAILED"


@dataclass(frozen=True)
class GradingRequest:
    grading_number: str
    session_number: str
    sheet_id: str
    scan_ref: str


@dataclass(frozen=True)
class GradingOutcome:
    grading_number: str
    session_number: str
    graded: bool


GRADING_STATUS = Attribute("grading-status", str)
SHEET_SCORE = Attribute("sheet-score", int)
SESSION_NUMBER = Attribute("session-number", str)


# dex:group group-id:grading group-label:"Grading"
# dex:explanation text:"Score the sheet with the scoring service and record the score."
class ScoreSheet(Step[GradingRequest]):
    def __init__(self, scoring: ScoringService) -> None:
        self.scoring = scoring

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(hours=2),  # grading takes one minute to one hour
            execute_retry=RetryPolicy(
                initial_interval=timedelta(seconds=5),
                backoff_coefficient=2.0,
                maximum_interval=timedelta(minutes=5),
                maximum_attempts=3,
            ),
        ).on_execute_failure_proceed_to(RecordGradingFailure)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: GradingRequest
    ) -> StepDecision:
        GRADING_STATUS.set(context, STATUS_GRADING)
        SESSION_NUMBER.set(context, input.session_number)
        score = await self.scoring.score_sheet(input.scan_ref, input.grading_number)
        SHEET_SCORE.set(context, score)
        GRADING_STATUS.set(context, STATUS_GRADED)
        return go_to(ReportToSession, GradingOutcome(input.grading_number, input.session_number, True))


# dex:group group-id:grading group-label:"Grading"
# dex:explanation text:"Record that the scoring service could not grade the sheet."
class RecordGradingFailure(Step[GradingRequest]):
    def execute(self, context: Context, input: GradingRequest) -> StepDecision:
        GRADING_STATUS.set(context, STATUS_FAILED)
        return go_to(ReportToSession, GradingOutcome(input.grading_number, input.session_number, False))


# dex:group group-id:report group-label:"Report"
# dex:explanation text:"Tell the marking session that this sheet is finished."
class ReportToSession(Step[GradingOutcome]):
    def __init__(self, session: SessionReporter) -> None:
        self.session = session

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=30),
            execute_retry=RetryPolicy(
                initial_interval=timedelta(seconds=1),
                backoff_coefficient=2.0,
                maximum_interval=timedelta(minutes=1),
            ),
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: GradingOutcome
    ) -> StepDecision:
        await self.session.report_sheet_result(
            input.session_number, input.grading_number, input.graded
        )
        return graceful_complete(input.graded)


class SheetGradingFlow(Flow[GradingRequest]):
    def __init__(self, scoring: ScoringService, session: SessionReporter) -> None:
        self.score_sheet = ScoreSheet(scoring)
        self.record_grading_failure = RecordGradingFailure()
        self.report_to_session = ReportToSession(session)

    def get_steps(self) -> StepList[GradingRequest]:
        return StepList.start_step(self.score_sheet).other_steps(
            self.record_grading_failure, self.report_to_session
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(GRADING_STATUS, SHEET_SCORE, SESSION_NUMBER)
