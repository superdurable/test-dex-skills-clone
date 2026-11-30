import hashlib
import json
from dataclasses import dataclass, field


GRADING_LIMIT = 10
WAITING_LIMIT = 2_000
MAX_IDENTIFIER_BYTES = 256


def identifier(value: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ValueError("Identifiers must be nonempty strings")
    if len(value.encode("utf-8")) > MAX_IDENTIFIER_BYTES:
        raise ValueError(f"Identifiers must be at most {MAX_IDENTIFIER_BYTES} UTF-8 bytes")
    return value


def stable_key(*parts: str) -> str:
    encoded = json.dumps(parts, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def session_flow_id(session_number: str, *, regrading: bool = False) -> str:
    prefix = "regrading" if regrading else "marking"
    return f"{prefix}-{stable_key(identifier(session_number))}"


@dataclass(frozen=True)
class Sheet:
    sheet_id: str
    candidate_number: str

    def __post_init__(self) -> None:
        identifier(self.sheet_id)
        identifier(self.candidate_number)


@dataclass(frozen=True)
class GradingJob:
    session_number: str
    grading_number: str
    sheet: Sheet
    operation_id: str
    previous_run_id: str = ""
    previously_scored: bool = False

    @classmethod
    def first(cls, session_number: str, sheet: Sheet) -> "GradingJob":
        number = f"G-{stable_key(session_number, sheet.sheet_id)}"
        return cls(session_number, number, sheet, stable_key("first", number))


@dataclass(frozen=True)
class SessionState:
    session_number: str
    regrading: bool
    waiting: list[GradingJob] = field(default_factory=list)
    active: list[GradingJob] = field(default_factory=list)
    graded: int = 0
    failed: int = 0
    closed: bool = False

    def progress(self) -> "SessionProgress":
        return SessionProgress(
            session_number=self.session_number,
            status="closed" if self.closed else "open",
            graded=self.graded,
            being_graded=len(self.active),
            waiting=len(self.waiting),
            failed=self.failed,
        )


@dataclass(frozen=True)
class SessionProgress:
    session_number: str
    status: str
    graded: int
    being_graded: int
    waiting: int
    failed: int


@dataclass(frozen=True)
class Admission:
    status: str
    grading_number: str
