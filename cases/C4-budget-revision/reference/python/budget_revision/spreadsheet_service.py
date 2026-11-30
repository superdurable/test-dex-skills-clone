"""Clients for the provided approval and spreadsheet services at DEX_TEST_SERVICES_URL."""

from __future__ import annotations

import json
import os
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from typing import Any

APPROVAL_CHECK_TIMEOUT_SECONDS = 4.5 * 3600
COMPUTE_TIMEOUT_SECONDS = 7 * 60
SHORT_CALL_TIMEOUT_SECONDS = 30


@dataclass(frozen=True)
class BudgetAdjustment:
    department: str
    amount_usd: float = field(metadata={"dex_json_name": "amountUsd"})


class ApprovalCheckFailedError(Exception):
    pass


def post_json(path: str, body: dict[str, Any], timeout_seconds: float) -> dict[str, Any]:
    """POSTs JSON to the provided services and returns the JSON answer; HTTP errors raise."""
    # Read at call time so that importing the Flow needs no environment.
    url = os.environ["DEX_TEST_SERVICES_URL"].rstrip("/") + path
    request = urllib.request.Request(
        url,
        data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=timeout_seconds) as response:
        return json.load(response)


class ApprovalServiceClient:
    def check_adjustment(self, adjustment: BudgetAdjustment) -> None:
        """Checks one department's adjustment; raises unless the check passed."""
        answer = post_json(
            "/approvals/checks",
            {"department": adjustment.department, "amount_usd": adjustment.amount_usd},
            APPROVAL_CHECK_TIMEOUT_SECONDS,
        )
        if answer.get("result") != "passed":
            raise ApprovalCheckFailedError(f"check of {adjustment.department}: {answer}")


class SpreadsheetServiceClient:
    def open_revision_draft(self, adjustment: BudgetAdjustment) -> str:
        """Opens a revision draft and returns its draft number; a failure raises."""
        answer = post_json(
            "/spreadsheet/revision-drafts",
            {"department": adjustment.department, "amount_usd": adjustment.amount_usd},
            SHORT_CALL_TIMEOUT_SECONDS,
        )
        return answer["draft_number"]

    def compute_revised_figures(self, adjustment: BudgetAdjustment) -> bool:
        """Returns True when computed, False when the service reports the adjustment obsolete.

        Any other failure raises, so the calling Step retries.
        """
        try:
            post_json(
                "/spreadsheet/revision-drafts/compute",
                {"department": adjustment.department},
                COMPUTE_TIMEOUT_SECONDS,
            )
        except urllib.error.HTTPError as error:
            if error.code == 409:
                return False
            raise
        return True

    def save_revised_sheet(self, adjustment: BudgetAdjustment) -> None:
        """Saves the computed draft; a failure raises."""
        post_json(
            "/spreadsheet/revision-drafts/save",
            {"department": adjustment.department},
            SHORT_CALL_TIMEOUT_SECONDS,
        )
