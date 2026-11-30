"""Plain data shared by the application Flow, the home-visit Flow and the stubs."""
from dataclasses import dataclass

# Application statuses (the value of the application's status Attribute).
STATUS_AWAITING_VISIT = "awaiting_visit"
STATUS_AWAITING_COUNSELOR = "awaiting_counselor"
STATUS_APPROVED = "approved"
STATUS_DECLINED = "declined"
STATUS_WITHDRAWN = "withdrawn"

# Home-visit states and verdicts.
VISIT_IN_PROGRESS = "in_progress"
VERDICT_PASSED = "passed"
VERDICT_FAILED = "failed"

# What happened to the visit when an application was withdrawn.
STOP_PENDING = "pending"
STOP_STOPPED = "stopped"
STOP_ALREADY_ENDED = "already_ended"
STOP_NOT_NEEDED = "not_needed"


@dataclass(frozen=True)
class VisitReport:
    """A finished visit. Also the report the visit sends to its application."""

    visit_number: str
    application_number: str
    verdict: str
    detail: str = ""


@dataclass(frozen=True)
class VisitReading:
    """What the application learns by looking at a visit directly."""

    ended: bool
    verdict: str = ""
    detail: str = ""


@dataclass(frozen=True)
class VisitServiceResult:
    """Answer of the external visit service. state: pending, passed or failed."""

    state: str
    detail: str = ""
