"""The provided home-visit service, called over HTTP at DEX_TEST_SERVICES_URL."""

from __future__ import annotations

import json
import os
import urllib.parse
import urllib.request
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from adoption_applications.home_visit_flow import HomeVisitRequest

VISIT_SCHEDULED = "scheduled"
VISIT_PASSED = "pass"
VISIT_FAILED = "fail"
VISIT_CANCELLED = "cancelled"

REQUEST_TIMEOUT_SECONDS = 30


class HomeVisitService:
    def __init__(self, base_url: str | None = None) -> None:
        self.base_url = (base_url or os.environ.get("DEX_TEST_SERVICES_URL", "")).rstrip("/")

    def book_visit(self, visit_number: str, reference: str, request: HomeVisitRequest) -> str:
        """Books the visit for its visit number and returns its status.

        A repeated booking with the same reference books it once; a new reference books again
        only after the earlier visit ended. An HTTP error raises, so the Execute fails and Dex
        retries it.
        """
        body = {
            "reference": reference,
            "visit_number": visit_number,
            "application_number": request.application_number,
            "applicant": request.applicant,
            "animal": request.animal,
        }
        return self.send("POST", "/visits/home-visits", body)["status"]

    def read_visit_status(self, visit_number: str) -> str:
        """Returns "scheduled" until the visit is done, then "pass" or "fail" ("cancelled" once cancelled)."""
        return self.send("GET", f"/visits/home-visits/{self.quote(visit_number)}")["status"]

    def cancel_visit(self, visit_number: str) -> None:
        """Cancels the visit number's scheduled visit so no visitor is sent.

        A booking still on its way is cancelled when it arrives, and a visit that is already
        done is unchanged, so this is safe right after stopping the visit Flow. An HTTP error
        raises, so the Execute fails and Dex retries it.
        """
        self.send("POST", f"/visits/home-visits/{self.quote(visit_number)}/cancellation", {})

    @staticmethod
    def quote(visit_number: str) -> str:
        return urllib.parse.quote(visit_number, safe="")

    def send(self, method: str, path: str, body: dict[str, str] | None = None) -> dict[str, str]:
        http_request = urllib.request.Request(
            f"{self.base_url}{path}",
            data=None if body is None else json.dumps(body).encode(),
            headers={"Content-Type": "application/json"},
            method=method,
        )
        with urllib.request.urlopen(http_request, timeout=REQUEST_TIMEOUT_SECONDS) as response:
            return json.load(response)
