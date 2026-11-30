"""Clients of the provided consumption and leak detection services (see SERVICES.md)."""

from __future__ import annotations

import json
import os
import urllib.error
import urllib.request
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from meter_readings.meter_reading_flow import MeterReading

# Both calls answer in under a second; the client timeout only guards a hung connection.
SERVICE_CALL_TIMEOUT_SECONDS = 30


class ServiceCallError(Exception):
    """A failed service call; the Step raises it so Dex retries the Execute."""


def post_service_json(path: str, body: dict[str, Any]) -> dict[str, Any]:
    base_url = os.environ.get("DEX_TEST_SERVICES_URL", "").rstrip("/")
    if not base_url:
        raise ServiceCallError("DEX_TEST_SERVICES_URL is not set")
    request = urllib.request.Request(
        base_url + path,
        data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=SERVICE_CALL_TIMEOUT_SECONDS) as response:
            return json.loads(response.read() or b"{}")
    except urllib.error.HTTPError as error:
        raise ServiceCallError(f"POST {path}: HTTP {error.code} {error.read()!r}") from error
    except (urllib.error.URLError, TimeoutError) as error:
        raise ServiceCallError(f"POST {path}: {error}") from error


@dataclass(frozen=True)
class LeakCheckResult:
    leak_suspected: bool


class ConsumptionService:
    def add_to_consumption_record(self, reading: MeterReading, reference: str) -> None:
        """Adds a reading to the household record; the service ignores a repeated reference."""
        post_service_json(
            "/consumption/readings",
            {
                "reference": reference,
                "meter_id": reading.meter_id,
                "sequence": reading.sequence,
                "volume_liters": reading.volume_liters,
            },
        )


class LeakDetectionService:
    def check_for_leak(self, reading: MeterReading) -> LeakCheckResult:
        """Checks one reading for a leak; the check changes nothing."""
        answer = post_service_json(
            "/leak-detection/checks",
            {
                "meter_id": reading.meter_id,
                "sequence": reading.sequence,
                "volume_liters": reading.volume_liters,
            },
        )
        return LeakCheckResult(leak_suspected=bool(answer.get("leak_suspected")))
