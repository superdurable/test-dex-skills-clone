"""The provided parking meter and treasury ledger services, called over HTTP at DEX_TEST_SERVICES_URL."""

from __future__ import annotations

import json
import os
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from typing import Any

METER_REQUEST_TIMEOUT_SECONDS = 30
# A booking can take up to 2 hours.
LEDGER_REQUEST_TIMEOUT_SECONDS = 2.5 * 3600


@dataclass(frozen=True)
class LedgerBooking:
    booking_id: str
    reference: str
    amount_cents: int


def services_base_url() -> str:
    return os.environ.get("DEX_TEST_SERVICES_URL", "").rstrip("/")


def call_service(request: urllib.request.Request, timeout_seconds: float) -> Any:
    """Sends one request and returns the JSON body; an HTTP error raises with the service's error text."""
    try:
        with urllib.request.urlopen(request, timeout=timeout_seconds) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        detail = error.read().decode(errors="replace")
        raise RuntimeError(f"{request.full_url} returned HTTP {error.code}: {detail}") from error


class ParkingMeterService:
    def sum_takings_since_previous_export(self, agreement_id: str, export_number: int) -> int:
        """Sums the takings since the previous export; the meter system keys each period by export number."""
        query = urllib.parse.urlencode(
            {"agreement_id": agreement_id, "export_number": export_number}
        )
        request = urllib.request.Request(f"{services_base_url()}/meters/takings?{query}")
        return int(call_service(request, METER_REQUEST_TIMEOUT_SECONDS)["amount_cents"])


class TreasuryLedger:
    def book_takings(
        self, reference: str, agreement_id: str, export_number: int, amount_cents: int
    ) -> LedgerBooking:
        """Books an amount; repeated bookings with the same reference count as one."""
        body = json.dumps(
            {
                "reference": reference,
                "agreement_id": agreement_id,
                "export_number": export_number,
                "amount_cents": amount_cents,
            }
        ).encode()
        request = urllib.request.Request(
            f"{services_base_url()}/ledger/bookings",
            data=body,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        booking = call_service(request, LEDGER_REQUEST_TIMEOUT_SECONDS)
        return LedgerBooking(booking["booking_id"], booking["reference"], amount_cents)
