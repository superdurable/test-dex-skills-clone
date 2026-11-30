"""The provided consulate portal and notification service, called over HTTP at DEX_TEST_SERVICES_URL."""

from __future__ import annotations

import asyncio
import json
import os
import urllib.error
import urllib.parse
import urllib.request
from enum import StrEnum
from typing import Any

# A client-side bound; callers also cancel the awaiting task with their own timeout.
HTTP_TIMEOUT_SECONDS = 10


class SecurityCheckStatus(StrEnum):
    RECEIVED = "received"
    IN_REVIEW = "in review"
    APPROVED = "approved"
    REFUSED = "refused"


class PortalRefusedError(RuntimeError):
    """Raised when the consulate portal refuses a submission."""


def services_base_url() -> str:
    return os.environ.get("DEX_TEST_SERVICES_URL", "").rstrip("/")


def call_service(method: str, path: str, body: dict[str, Any] | None = None) -> Any:
    """Sends one blocking request and returns the JSON body; an HTTP error raises."""
    data = json.dumps(body).encode() if body is not None else None
    request = urllib.request.Request(
        f"{services_base_url()}{path}",
        data=data,
        headers={"Content-Type": "application/json"},
        method=method,
    )
    try:
        with urllib.request.urlopen(request, timeout=HTTP_TIMEOUT_SECONDS) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        detail = error.read().decode(errors="replace")
        message = f"{method} {path} returned HTTP {error.code}: {detail}"
        if error.code == 422:
            raise PortalRefusedError(message) from error
        raise RuntimeError(message) from error


class ConsulatePortal:
    """The consulate portal; each call runs in a thread so the caller can cancel its wait."""

    async def submit_application(
        self, reference: str, application_number: str, traveler: str, documents: list[str]
    ) -> str:
        """Repeats with the same reference are one submission and return the same case number."""
        response = await asyncio.to_thread(
            call_service,
            "POST",
            "/portal/applications",
            {
                "reference": reference,
                "application_number": application_number,
                "traveler": traveler,
                "documents": documents,
            },
        )
        return response["case_number"]

    async def lookup_check_status(self, case_number: str) -> SecurityCheckStatus:
        """Returns the current security check status of the case."""
        path = f"/portal/cases/{urllib.parse.quote(case_number, safe='')}/security-check"
        response = await asyncio.to_thread(call_service, "GET", path)
        return SecurityCheckStatus(response["status"])

    async def withdraw_case(self, case_number: str) -> None:
        """Withdraws the case; withdrawing an already withdrawn case changes nothing."""
        path = f"/portal/cases/{urllib.parse.quote(case_number, safe='')}/withdrawal"
        await asyncio.to_thread(call_service, "POST", path, {})


class NotificationService:
    """Staff and traveler notifications."""

    def notify_staff(self, application_number: str, message: str) -> None:
        call_service(
            "POST",
            "/notifications/staff",
            {"application_number": application_number, "message": message},
        )

    def notify_traveler(self, application_number: str, traveler: str, message: str) -> None:
        call_service(
            "POST",
            "/notifications/travelers",
            {"application_number": application_number, "traveler": traveler, "message": message},
        )
