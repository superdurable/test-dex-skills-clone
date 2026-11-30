"""The provided SMS gateway, called over HTTP at DEX_TEST_SERVICES_URL."""

from __future__ import annotations

import json
import os
import urllib.request

REQUEST_TIMEOUT_SECONDS = 60


class SmsGateway:
    def __init__(self, base_url: str | None = None) -> None:
        self.base_url = (base_url or os.environ.get("DEX_TEST_SERVICES_URL", "")).rstrip("/")

    def send_text(self, phone_number: str, text: str, reference: str, tag: str) -> str:
        """Sends one text message and returns the gateway's message ID.

        The gateway drops a repeat with the same reference, so a retry after a
        timeout never reaches the patient twice. A timeout or HTTP error raises,
        so the Execute fails and Dex retries it with the same reference.
        """
        body = json.dumps(
            {"reference": reference, "phone_number": phone_number, "text": text, "tag": tag}
        ).encode()
        request = urllib.request.Request(
            f"{self.base_url}/sms/messages",
            data=body,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(request, timeout=REQUEST_TIMEOUT_SECONDS) as response:
            return json.load(response)["message_id"]
