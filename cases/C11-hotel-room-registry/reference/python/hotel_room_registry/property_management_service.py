"""The provided property management system, called over HTTP at DEX_TEST_SERVICES_URL; it answers within a few seconds."""

from __future__ import annotations

import json
import os
import urllib.request
from datetime import timedelta


class PropertyManagementSystem:
    def __init__(self, base_url: str | None = None) -> None:
        self.base_url = (base_url or os.environ.get("DEX_TEST_SERVICES_URL", "")).rstrip("/")

    def issue_room_registration_number(
        self, reference: str, hotel_code: str, room_number: str, timeout: timedelta
    ) -> str:
        """Issues the room's registration number; a repeated reference returns the same number.

        The call blocks, so Dex cancellation cannot reach it; `timeout` is the HTTP client timeout.
        An HTTP error or timeout raises, so the Execute fails and Dex retries it with the same reference.
        """
        body = json.dumps(
            {"reference": reference, "hotel_code": hotel_code, "room_number": room_number}
        ).encode()
        request = urllib.request.Request(
            f"{self.base_url}/pms/registration-numbers",
            data=body,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(request, timeout=timeout.total_seconds()) as response:
            return json.load(response)["registration_number"]
