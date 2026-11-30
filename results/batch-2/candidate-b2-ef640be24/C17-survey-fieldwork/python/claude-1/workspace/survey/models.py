"""Typed values shared by the Study and Fieldwork Flows."""

from dataclasses import dataclass, field

KIND_FULL = "full"
KIND_QUICK = "quick"

OUTCOME_COMPLETED = "completed"
OUTCOME_FAILED = "failed"

MIN_PANELS = 2
MAX_PANELS = 500


@dataclass(frozen=True)
class FieldworkOutcome:
    state: str  # OUTCOME_COMPLETED or OUTCOME_FAILED
    response_count: int | None = None
    detail: str = ""


@dataclass(frozen=True)
class FieldworkEnd:
    """What a finished fieldwork tells its study, and what a report lists per panel."""

    panel: str
    fieldwork_number: str
    state: str
    response_count: int | None = None
    detail: str = ""


@dataclass(frozen=True)
class StudyReport:
    study_number: str
    kind: str
    ended: list[FieldworkEnd] = field(default_factory=list)
    # Quick studies only: fieldwork numbers that were stopped when the study closed.
    stopped_fieldwork_numbers: list[str] = field(default_factory=list)
