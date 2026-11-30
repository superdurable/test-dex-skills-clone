"""One sheet's grading job, tracked and regradable by its own grading number."""
import asyncio
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    AsyncContext, Attribute, Context, Flow, FlowNotActiveOrNotFoundError,
    FlowNotFoundError, PersistenceSchema, RetryPolicy, Step, StepDecision,
    StepList, StepOptions, go_to, graceful_complete,
)

from marking.gateway import Gateway
from marking.models import (
    GradingReport, GradingRequest, SheetGrade, session_flow_id,
)
from marking.services import ScoringService

SHEET_GRADE = Attribute("sheet-grade", SheetGrade)

SCORING_CALL_TIMEOUT = timedelta(minutes=90)  # grading takes one minute to an hour
SCORING_ATTEMPTS = 3
REPORT_ATTEMPTS = 30


@dataclass(frozen=True)
class GradingOutcome:
    session_number: str
    sheet_id: str
    grade: SheetGrade


# dex:group group-id:grading group-label:"Grading"
# dex:explanation text:"Call the scoring service for the sheet and store the grade."
class ScoreSheet(Step[GradingRequest]):
    def __init__(self, scoring: ScoringService) -> None:
        self.scoring = scoring

    def get_step_options(self) -> StepOptions:
        # The scoring call is silent for up to an hour, so the heartbeat timeout
        # covers the whole method timeout; retries cover several near-full attempts.
        return StepOptions(
            execute_method_timeout=SCORING_CALL_TIMEOUT,
            heartbeat_timeout=SCORING_CALL_TIMEOUT,
            execute_retry=RetryPolicy(
                maximum_attempts=SCORING_ATTEMPTS,
                total_duration=SCORING_CALL_TIMEOUT * SCORING_ATTEMPTS + timedelta(minutes=30),
            ),
        ).on_execute_failure_proceed_to(RecordScoringFailure)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: GradingRequest
    ) -> StepDecision:
        grade = await asyncio.to_thread(self.scoring.score_sheet, input.sheet)
        SHEET_GRADE.set(context, grade)
        return go_to(
            ReportSheetOutcome,
            GradingOutcome(input.session_number, input.sheet.sheet_id, grade),
        )


# dex:group group-id:grading group-label:"Grading"
# dex:explanation text:"Scoring kept failing; record the sheet as failed so the session is not stuck."
class RecordScoringFailure(Step[GradingRequest]):
    def execute(self, context: Context, input: GradingRequest) -> StepDecision:
        failure = context.recovery_error
        grade = SheetGrade(
            status="failed", detail=failure.detail if failure is not None else "scoring failed"
        )
        SHEET_GRADE.set(context, grade)
        return go_to(
            ReportSheetOutcome,
            GradingOutcome(input.session_number, input.sheet.sheet_id, grade),
        )


# dex:group group-id:report group-label:"Report"
# dex:explanation text:"Tell the marking session that this sheet is no longer being graded."
class ReportSheetOutcome(Step[GradingOutcome]):
    def __init__(self, gateway: Gateway) -> None:
        self.gateway = gateway

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=30),
            execute_retry=RetryPolicy(
                maximum_attempts=REPORT_ATTEMPTS, total_duration=timedelta(minutes=30)
            ),
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: GradingOutcome
    ) -> StepDecision:
        report = GradingReport(input.sheet_id, input.grade.status == "graded")
        try:
            # The session ignores a repeated report for the same sheet.
            await self.gateway.client.invoke_rpc(
                self.gateway.session_flow.report_sheet_graded,
                session_flow_id(input.session_number),
                report,
            )
        except (FlowNotActiveOrNotFoundError, FlowNotFoundError):
            pass  # session was stopped by an operator; nothing to report to
        return graceful_complete(input.grade)


class SheetGradingFlow(Flow[GradingRequest]):
    def __init__(self, scoring: ScoringService, gateway: Gateway) -> None:
        self.score_sheet = ScoreSheet(scoring)
        self.record_scoring_failure = RecordScoringFailure()
        self.report_sheet_outcome = ReportSheetOutcome(gateway)

    def get_steps(self) -> StepList[GradingRequest]:
        return StepList.start_step(self.score_sheet).other_steps(
            self.record_scoring_failure, self.report_sheet_outcome
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(SHEET_GRADE)
