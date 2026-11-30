"""External collaborators, replaced by fixed-result stand-ins.

No real service is called anywhere in this project.
"""

from __future__ import annotations

from typing import Protocol

VISIT_PASS = "pass"
VISIT_FAIL = "fail"
VISIT_TIMED_OUT = "timed_out"  # the visit job's own 21-day limit; never returned by the service


class VisitService(Protocol):
    def get_visit_result(self, visit_number: str) -> str | None:
        """Return "pass", "fail", or None while the visit is still going."""


class FixedVisitService:
    """Fixed results, chosen by the visit number's suffix.

    ``...-FAIL`` fails, ``...-SLOW`` never finishes (the visit stays in progress),
    anything else passes.
    """

    def get_visit_result(self, visit_number: str) -> str | None:
        if visit_number.endswith("-SLOW"):
            return None
        if visit_number.endswith("-FAIL"):
            return VISIT_FAIL
        return VISIT_PASS
