"""Fake external services: fixed results, no network, no real systems.

The approval service always passes. The spreadsheet service obeys the flags
carried by an adjustment. Every call is recorded, never deduplicated, so tests
can check ordering, retries, and that two adjustments never overlap.
"""

import asyncio
from dataclasses import dataclass, field


@dataclass(frozen=True)
class ComputeOutcome:
    obsolete: bool
    figures: dict[str, int]


@dataclass
class FakeApprovalService:
    delay_seconds: float = 0.0
    calls: list[str] = field(default_factory=list)

    async def check(self, department: str) -> bool:
        self.calls.append(department)
        await asyncio.sleep(self.delay_seconds)
        return True


@dataclass
class FakeSpreadsheetService:
    delay_seconds: float = 0.0
    # (operation, department, succeeded) in call order.
    events: list[tuple[str, str, bool]] = field(default_factory=list)
    saved: list[str] = field(default_factory=list)

    async def open_draft(self, idempotency_key: str, department: str, fail: bool) -> str:
        await asyncio.sleep(self.delay_seconds)
        self.events.append(("open_draft", department, not fail))
        if fail:
            raise RuntimeError("spreadsheet service could not open the draft")
        return f"draft-{idempotency_key}"

    async def compute(self, draft_id: str, department: str, amount_cents: int, obsolete: bool) -> ComputeOutcome:
        await asyncio.sleep(self.delay_seconds)
        self.events.append(("compute", department, True))
        if obsolete:
            return ComputeOutcome(obsolete=True, figures={})
        return ComputeOutcome(obsolete=False, figures={"adjustment_cents": amount_cents, "revised_balance_cents": 1_000_000 + amount_cents})

    async def save(self, draft_id: str, department: str, figures: dict[str, int], fail: bool) -> None:
        await asyncio.sleep(self.delay_seconds)
        self.events.append(("save", department, not fail))
        if fail:
            raise RuntimeError("spreadsheet service could not save the sheet")
        self.saved.append(department)
