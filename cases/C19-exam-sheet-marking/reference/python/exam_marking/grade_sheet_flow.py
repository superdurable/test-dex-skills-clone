"""GradeSheetFlow: grading one sheet is its own job; its Flow ID is the grading number."""

from __future__ import annotations

from datetime import timedelta

from dex import Context, Flow, Step, StepDecision, StepList, StepOptions, graceful_complete

from exam_marking.scoring_service import SCORING_TIMEOUT, ExamSheet, ScoringService


# dex:group group-id:grading group-label:"Grading"
# dex:explanation text:"Ask the scoring service for the sheet's score and complete with it."
class ScoreSheet(Step[ExamSheet]):
    def __init__(self, scoring: ScoringService) -> None:
        self.scoring = scoring

    def get_step_options(self) -> StepOptions:
        # Scoring is one silent call of up to an hour, so the attempt and its liveness deadline cover it.
        budget = SCORING_TIMEOUT + timedelta(minutes=5)
        return StepOptions(execute_method_timeout=budget, heartbeat_timeout=budget)

    def execute(self, context: Context, sheet: ExamSheet) -> StepDecision:
        grade = self.scoring.score_sheet(sheet, context.flow_id)
        return graceful_complete(grade)


class GradeSheetFlow(Flow[ExamSheet]):
    def __init__(self, scoring: ScoringService) -> None:
        self.score_sheet = ScoreSheet(scoring)

    def get_steps(self) -> StepList[ExamSheet]:
        return StepList.start_step(self.score_sheet)
