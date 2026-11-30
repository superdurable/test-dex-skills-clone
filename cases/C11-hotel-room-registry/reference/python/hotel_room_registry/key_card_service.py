"""The provided key-card system, called over HTTP at DEX_TEST_SERVICES_URL; a setup takes several minutes."""

from __future__ import annotations

import json
import os
import urllib.request
from dataclasses import dataclass, field
from datetime import timedelta


@dataclass(frozen=True)
class KeyCardSetup:
    reference: str
    lock_id: str = field(metadata={"dex_json_name": "lockId"})
    encoder_profile: str = field(metadata={"dex_json_name": "encoderProfile"})


class KeyCardService:
    def __init__(self, base_url: str | None = None) -> None:
        self.base_url = (base_url or os.environ.get("DEX_TEST_SERVICES_URL", "")).rstrip("/")

    def set_up_room_key_cards(
        self, reference: str, hotel_code: str, room_number: str, timeout: timedelta
    ) -> KeyCardSetup:
        """Sets up the room's door lock and card encoder; a repeated reference returns the same result.

        The call blocks, so Dex cancellation cannot reach it; `timeout` is the HTTP client timeout.
        """
        body = json.dumps(
            {"reference": reference, "hotel_code": hotel_code, "room_number": room_number}
        ).encode()
        request = urllib.request.Request(
            f"{self.base_url}/key-cards/room-setups",
            data=body,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(request, timeout=timeout.total_seconds()) as response:
            setup = json.load(response)
        return KeyCardSetup(
            reference=reference,
            lock_id=setup["lock_id"],
            encoder_profile=setup["encoder_profile"],
        )
