"""Payload types and naming helpers shared by the marking flows."""
from dataclasses import dataclass, field
from urllib.parse import quote

MAX_WAITING = 2000       # sheets waiting per session
MAX_CONCURRENT = 10      # sheets of one session graded at the same time (scoring license)


def session_flow_id(session_number: str) -> str:
    return f"marking-session-{quote(session_number, safe='')}"


def grading_number(session_number: str, sheet_id: str) -> str:
    """The grading number is the Flow ID of the sheet's grading job."""
    q = quote(session_number, safe="")
    return f"grading-{len(q)}-{q}-{quote(sheet_id, safe='')}"


def sheet_key(sheet_id: str) -> str:
    """AttributeMap / ChannelMap instance name for a sheet (no '/')."""
    return quote(sheet_id, safe="")


@dataclass(frozen=True)
class Sheet:
    sheet_id: str
    candidate_number: str


@dataclass(frozen=True)
class SessionStart:
    session_number: str
    sheets: list[Sheet] = field(default_factory=list)


@dataclass(frozen=True)
class SheetTicket:
    """A sheet being graded by one worker, with the claimed grading run."""
    sheet: Sheet
    run_id: str = ""


@dataclass(frozen=True)
class GradeRequest:
    session_flow_id: str
    session_number: str
    sheet_id: str
    candidate_number: str


@dataclass(frozen=True)
class GradeOutcome:
    sheet_id: str
    run_id: str
    status: str            # "graded" or "failed"
    score: int = 0
    detail: str = ""


@dataclass(frozen=True)
class SubmitResult:
    status: str            # "accepted", "duplicate" or "full"
    waiting: int = 0


@dataclass(frozen=True)
class SessionSummary:
    graded: int
    failed: int


@dataclass(frozen=True)
class Admitted:
    candidate_number: str
