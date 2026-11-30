"""External services replaced by functions with fixed results."""
from typing import Protocol

from adoption.models import VERDICT_FAILED, VERDICT_PASSED, VisitServiceResult


class VisitService(Protocol):
    async def get_visit_result(self, visit_number: str) -> VisitServiceResult: ...


class FixedVisitService:
    """Fixed answers chosen by the visit number, so every journey is repeatable.

    A number ending in "-fail" fails, one ending in "-slow" never finishes
    (the visitor is still on the way), anything else passes.
    """

    async def get_visit_result(self, visit_number: str) -> VisitServiceResult:
        if visit_number.endswith("-slow"):
            return VisitServiceResult("pending")
        if visit_number.endswith("-fail"):
            return VisitServiceResult(VERDICT_FAILED, "home not suitable")
        return VisitServiceResult(VERDICT_PASSED, "home suitable")
