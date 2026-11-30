"""Typed payloads shared by the marking-session and sheet-grading Flows."""
from dataclasses import dataclass, field

MAX_CONCURRENT_GRADINGS = 10  # scoring licence, per session
MAX_WAITING_SHEETS = 2000  # per session


def session_flow_id(session_number: str) -> str:
    return f"session-{session_number}"


def grading_number(session_number: str, sheet_id: str) -> str:
    """The grading number is the Flow ID of the sheet's grading job."""
    return f"grading-{session_number}-{sheet_id}"


@dataclass(frozen=True)
class Sheet:
    sheet_id: str
    station: str
    image_ref: str


@dataclass(frozen=True)
class SessionStart:
    session_number: str
    first_batch: list[Sheet]


@dataclass(frozen=True)
class SessionState:
    """One snapshot so marking leads always read consistent counts."""

    waiting: int = 0
    graded: int = 0
    failed: int = 0
    in_flight: list[str] = field(default_factory=list)  # sheet ids being graded (<= 10)
    refused_at_start: list[str] = field(default_factory=list)  # first-batch overflow


@dataclass(frozen=True)
class SessionResult:
    session_number: str
    graded: int
    failed: int


@dataclass(frozen=True)
class GradingRequest:
    session_number: str
    sheet: Sheet


@dataclass(frozen=True)
class SheetGrade:
    status: str  # "graded" | "failed"
    score: int = 0
    detail: str = ""


@dataclass(frozen=True)
class GradingReport:
    sheet_id: str
    ok: bool


# Outcomes of submitting a sheet, as told to the station.
ACCEPTED = "ACCEPTED"
SESSION_FULL = "SESSION_FULL"  # send again later
SESSION_ENDED = "SESSION_ENDED"  # refused: the session has ended


@dataclass(frozen=True)
class SessionCounts:
    session_number: str
    graded: int
    grading: int
    waiting: int
    failed: int
    is_open: bool


@dataclass(frozen=True)
class GradingBatch:
    session_number: str
    sheets: list[Sheet]


def session_number_of(flow_id: str) -> str:
    return flow_id.removeprefix("session-")
