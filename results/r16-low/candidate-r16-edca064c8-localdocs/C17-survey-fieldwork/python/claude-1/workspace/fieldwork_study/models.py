"""Payloads shared by the fieldwork and study Flows."""
from __future__ import annotations

import os
from dataclasses import dataclass, field
from datetime import timedelta

FIELDWORK_LIMIT = timedelta(days=30)
POLL_SECONDS = int(os.environ.get("FIELDWORK_POLL_SECONDS", "10"))
POLL_INTERVAL = timedelta(seconds=POLL_SECONDS)


@dataclass(frozen=True)
class FieldworkRequest:
    """The details of one fieldwork; its identity is the fieldwork number."""

    fieldwork_number: str
    panel_id: str
    questionnaire: str


@dataclass(frozen=True)
class FieldworkOutcome:
    """status: completed (with response_count), failed, or stopped."""

    status: str
    response_count: int = 0


@dataclass(frozen=True)
class StudyRequest:
    study_number: str
    questionnaire: str
    kind: str  # "full" or "quick"
    panels: list[str]


@dataclass(frozen=True)
class PanelEntry:
    panel_id: str
    fieldwork_number: str
    admitted: bool
    run_id: str = ""


@dataclass(frozen=True)
class PanelResult:
    panel_id: str
    fieldwork_number: str
    status: str  # completed | failed | stopped
    response_count: int = 0


@dataclass(frozen=True)
class StudyReport:
    study_number: str
    kind: str
    state: str = "starting"  # starting | running | closed
    ended: list[PanelResult] = field(default_factory=list)
    still_running: list[str] = field(default_factory=list)  # fieldwork numbers
    stopped_fieldworks: list[str] = field(default_factory=list)
    not_admitted: list[str] = field(default_factory=list)  # panel ids


def fieldwork_number_for(study_number: str, panel_id: str) -> str:
    return f"FW-{study_number}-{panel_id}"


def study_flow_id(study_number: str) -> str:
    return f"study-{study_number}"
