"""Fake external services. They return fixed results, driven only by the adjustment's flags."""

from dataclasses import dataclass


@dataclass(frozen=True)
class Adjustment:
    department: str
    amount_cents: int
    # Test flags for the fake spreadsheet service.
    fail_open_draft: bool = False
    obsolete: bool = False
    fail_save: bool = False


@dataclass(frozen=True)
class Computation:
    obsolete: bool
    revised_total_cents: int = 0


class ApprovalService:
    """Fake department approval service: always approves (a real check can take hours)."""

    async def check(self, adjustment: Adjustment) -> bool:
        return True


class SpreadsheetService:
    """Fake spreadsheet service with the three calls of an application."""

    BASE_TOTAL_CENTS = 1_000_000

    async def open_draft(self, adjustment: Adjustment) -> str:
        if adjustment.fail_open_draft:
            raise RuntimeError("spreadsheet service could not open the draft")
        return f"draft-{adjustment.department}"

    async def compute(self, draft_id: str, adjustment: Adjustment) -> Computation:
        if adjustment.obsolete:
            return Computation(obsolete=True)
        return Computation(False, self.BASE_TOTAL_CENTS + adjustment.amount_cents)

    async def save(self, draft_id: str, adjustment: Adjustment, revised_total_cents: int) -> None:
        if adjustment.fail_save:
            raise RuntimeError("spreadsheet service could not save the sheet")
