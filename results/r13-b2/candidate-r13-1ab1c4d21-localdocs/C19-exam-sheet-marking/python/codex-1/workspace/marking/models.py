from dataclasses import dataclass
from hashlib import sha256

SLOTS = 10
WAITING_LIMIT = 2_000


@dataclass(frozen=True)
class Sheet:
    sheet_id: str
    candidate_number: str


@dataclass(frozen=True)
class Job:
    session_number: str
    grading_number: str
    sheet: Sheet


@dataclass(frozen=True)
class Work:
    operation: str
    job: Job
    regrade: bool = False


@dataclass(frozen=True)
class Outcome:
    operation: str
    succeeded: bool
    newly_graded: bool
    regrade: bool


def id_for(*parts: str) -> str:
    return sha256("\0".join(parts).encode()).hexdigest()[:32]


def session_id(session_number: str) -> str:
    return f"marking-{id_for(session_number)}"


def regrade_dispatcher_id(session_number: str) -> str:
    return f"remarking-{id_for(session_number)}"


def grade_id(grading_number: str) -> str:
    return f"grading-{grading_number}"
