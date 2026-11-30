"""Fake external services. They return fixed results; the adjustment's test
flags decide the failures. No real service is called."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .flow import Adjustment


class ServiceError(Exception):
    """A fake service call failed (retryable by Dex)."""


@dataclass(frozen=True)
class ApprovalVerdict:
    approved: bool
    reason: str = ""


@dataclass(frozen=True)
class DraftComputation:
    obsolete: bool
    figures: str = ""


def check_approval(adjustment: Adjustment) -> ApprovalVerdict:
    """Department approval service (really takes hours)."""
    if adjustment.fail_approval_check:
        raise ServiceError("approval service unavailable")
    if adjustment.approval_rejected:
        return ApprovalVerdict(False, "approval rejected by department service")
    return ApprovalVerdict(True)


def open_revision_draft(adjustment: Adjustment) -> str:
    if adjustment.fail_open_draft:
        raise ServiceError("spreadsheet service could not open the draft")
    return f"draft-{adjustment.department}"


def compute_revision(adjustment: Adjustment, draft_id: str) -> DraftComputation:
    """Slow spreadsheet call (can take minutes)."""
    if adjustment.obsolete:
        return DraftComputation(obsolete=True)
    return DraftComputation(False, f"{draft_id}: balance {adjustment.amount_cents:+d} cents")


def save_revised_sheet(adjustment: Adjustment, draft_id: str, figures: str) -> None:
    if adjustment.fail_save:
        raise ServiceError("spreadsheet service could not save the sheet")
