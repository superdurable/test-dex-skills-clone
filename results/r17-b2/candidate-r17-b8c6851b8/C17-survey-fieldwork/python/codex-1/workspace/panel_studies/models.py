from dataclasses import dataclass, field
from typing import Literal


@dataclass(frozen=True)
class Panel:
    panel_id: str
    fieldwork_number: str


@dataclass(frozen=True)
class FieldworkRequest:
    fieldwork_number: str
    panel_id: str
    questionnaire: str


@dataclass(frozen=True)
class StudyRequest:
    study_number: str
    questionnaire: str
    kind: Literal["full", "quick"]
    panels: list[Panel]


@dataclass(frozen=True)
class Outcome:
    status: Literal["completed", "failed", "stopped"]
    response_count: int | None = None
    reason: str | None = None


@dataclass(frozen=True)
class Admission:
    panel: Panel
    run_id: str | None


@dataclass(frozen=True)
class PanelResult:
    panel: Panel
    run_id: str
    outcome: Outcome


@dataclass(frozen=True)
class StudyUpdate:
    admission: Admission | None = None
    result: PanelResult | None = None


@dataclass(frozen=True)
class StudyProgress:
    admissions: dict[str, Admission] = field(default_factory=dict)
    ended: dict[str, PanelResult] = field(default_factory=dict)
    settling: bool = False


@dataclass(frozen=True)
class StudyReport:
    study_number: str
    kind: Literal["full", "quick"]
    ended: list[PanelResult]
    stopped_fieldwork_numbers: list[str]
    not_admitted: list[Panel]
