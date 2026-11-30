"""Stand-in for the external scoring service: fixed result, no network."""
from marking.models import Sheet, SheetGrade


class ScoringService:
    def score_sheet(self, sheet: Sheet) -> SheetGrade:
        return SheetGrade(status="graded", score=75)
