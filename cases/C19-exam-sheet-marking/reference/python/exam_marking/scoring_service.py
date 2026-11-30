"""Exam sheet types and the provided scoring service, called over HTTP at DEX_TEST_SERVICES_URL."""

from __future__ import annotations

import json
import os
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from datetime import timedelta

# Scoring one sheet takes from a minute to an hour; the HTTP wait covers the hour.
SCORING_TIMEOUT = timedelta(minutes=70)


@dataclass(frozen=True)
class ExamSheet:
    sheet_id: str = field(metadata={"dex_json_name": "sheetId"})
    candidate_number: str = field(metadata={"dex_json_name": "candidateNumber"})
    station_id: str = field(metadata={"dex_json_name": "stationId"})


@dataclass(frozen=True)
class SheetGrade:
    sheet_id: str = field(metadata={"dex_json_name": "sheetId"})
    score: int


class ScoringServiceError(RuntimeError):
    """The scoring service failed the call; the Step retry policy decides what happens next."""


class ScoringService:
    def __init__(self, base_url: str | None = None) -> None:
        self.base_url = (base_url or os.environ["DEX_TEST_SERVICES_URL"]).rstrip("/")

    def score_sheet(self, sheet: ExamSheet, grading_number: str) -> SheetGrade:
        """Scores one sheet for the grading job with this grading number."""
        body = {
            "grading_number": grading_number,
            "sheet_id": sheet.sheet_id,
            "candidate_number": sheet.candidate_number,
        }
        request = urllib.request.Request(
            self.base_url + "/scoring/scores",
            data=json.dumps(body).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(request, timeout=SCORING_TIMEOUT.total_seconds()) as response:
                result = json.loads(response.read())
        except urllib.error.HTTPError as error:
            raise ScoringServiceError(f"scoring returned {error.code}: {error.read()!r}") from error
        return SheetGrade(sheet_id=str(result["sheet_id"]), score=int(result["score"]))
