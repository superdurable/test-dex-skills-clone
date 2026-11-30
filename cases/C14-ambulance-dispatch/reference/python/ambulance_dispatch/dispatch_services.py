"""Clients of the provided geocoding, station directory, rostering, and dispatch services.

The endpoints are described in SERVICES.md. The base URL comes from DEX_TEST_SERVICES_URL.
"""

from __future__ import annotations

import http.client
import json
import os
import socket
import threading
from dataclasses import dataclass, field
from typing import Any, Callable
from urllib.parse import urlencode, urlsplit

GEOCODING_PROVIDERS = ("atlas-geo", "beacon-maps", "compass-locate")

# Client timeouts; each matches the Step's execute method timeout.
GEOCODING_TIMEOUT_SECONDS = 5 * 60
ROSTERING_TIMEOUT_SECONDS = 10 * 60
SHORT_CALL_TIMEOUT_SECONDS = 30
# How often an open lookup or crew request checks whether Dex canceled its Step.
CANCELLATION_CHECK_SECONDS = 0.2


@dataclass(frozen=True)
class Location:
    latitude: float
    longitude: float
    formatted_address: str = field(metadata={"dex_json_name": "formattedAddress"})


@dataclass(frozen=True)
class CrewOffer:
    station_id: str = field(metadata={"dex_json_name": "stationId"})
    crew_id: str = field(metadata={"dex_json_name": "crewId"})
    arrival_estimate_minutes: int = field(metadata={"dex_json_name": "arrivalEstimateMinutes"})


class RequestCanceledError(Exception):
    pass


class ServiceCallError(Exception):
    """A failed call (such as HTTP 503 or 504); the Step raises it so Dex retries."""


def call_service(
    method: str,
    path: str,
    body: dict[str, Any] | None,
    timeout_seconds: float,
    is_canceled: Callable[[], bool] = lambda: False,
) -> dict[str, Any]:
    """Sends one request; closes the connection as soon as is_canceled() turns true."""
    if is_canceled():
        raise RequestCanceledError(f"{method} {path} canceled before it was sent")
    base_url = os.environ.get("DEX_TEST_SERVICES_URL", "")
    if not base_url:
        raise ServiceCallError("DEX_TEST_SERVICES_URL is not set")
    base = urlsplit(base_url)
    connection = http.client.HTTPConnection(base.hostname, base.port, timeout=timeout_seconds)
    finished = threading.Event()

    def close_when_canceled() -> None:
        while not finished.wait(CANCELLATION_CHECK_SECONDS):
            if is_canceled():
                # Shutting the socket wakes the blocked read and ends the provider's billing.
                try:
                    connection.sock.shutdown(socket.SHUT_RDWR)
                except (AttributeError, OSError):
                    pass
                return

    try:
        payload = json.dumps(body).encode() if body is not None else None
        connection.request(
            method, base.path.rstrip("/") + path, body=payload,
            headers={"Content-Type": "application/json"},
        )
        threading.Thread(target=close_when_canceled, daemon=True).start()
        response = connection.getresponse()
        data = response.read()
    except (OSError, http.client.HTTPException) as error:
        if is_canceled():
            raise RequestCanceledError(f"{method} {path} closed after cancellation") from error
        raise ServiceCallError(f"{method} {path}: {error}") from error
    finally:
        finished.set()
        connection.close()
    if response.status != 200:
        raise ServiceCallError(f"{method} {path}: HTTP {response.status} {data!r}")
    return json.loads(data or b"{}")


class GeocodingService:
    """Each provider bills while a request is open; a canceled request is closed at once."""

    def locate_address(
        self, provider: str, caller_address: str, is_canceled: Callable[[], bool]
    ) -> Location:
        answer = call_service(
            "POST",
            f"/geocoding/{provider}/locate",
            {"address": caller_address},
            GEOCODING_TIMEOUT_SECONDS,
            is_canceled,
        )
        return Location(
            latitude=float(answer["latitude"]),
            longitude=float(answer["longitude"]),
            formatted_address=str(answer["formatted_address"]),
        )


class StationDirectory:
    def nearest_stations(self, location: Location, count: int) -> list[str]:
        """Returns the IDs of the stations nearest to the location, nearest first."""
        query = urlencode({"latitude": location.latitude, "longitude": location.longitude})
        answer = call_service("GET", f"/stations/nearest?{query}", None, SHORT_CALL_TIMEOUT_SECONDS)
        return [station["station_id"] for station in answer["stations"]][:count]


class RosteringService:
    """A station's rostering system: it always offers a crew; closing the request withdraws it."""

    def request_crew(
        self, station_id: str, incident_number: str, is_canceled: Callable[[], bool]
    ) -> CrewOffer:
        answer = call_service(
            "POST",
            f"/rostering/stations/{station_id}/crew-requests",
            {"incident_number": incident_number},
            ROSTERING_TIMEOUT_SECONDS,
            is_canceled,
        )
        return CrewOffer(
            station_id=str(answer["station_id"]),
            crew_id=str(answer["crew_id"]),
            arrival_estimate_minutes=int(answer["arrival_estimate_minutes"]),
        )


class DispatchService:
    """Drops a repeated dispatch with the same reference; it may time out after dispatching."""

    def dispatch_crew(
        self, incident_number: str, crew: CrewOffer, location: Location, reference: str
    ) -> None:
        call_service(
            "POST",
            "/dispatch/crews",
            {
                "reference": reference,
                "incident_number": incident_number,
                "station_id": crew.station_id,
                "crew_id": crew.crew_id,
                "latitude": location.latitude,
                "longitude": location.longitude,
            },
            SHORT_CALL_TIMEOUT_SECONDS + 60,
        )
