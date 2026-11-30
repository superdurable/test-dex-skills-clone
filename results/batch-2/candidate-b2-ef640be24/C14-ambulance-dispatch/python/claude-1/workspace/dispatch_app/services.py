"""Stand-ins for the external services. Each returns fixed results; no network is used.

Replace the bodies with real provider clients. The signatures are the contract the Flow uses.
"""
from __future__ import annotations

import asyncio
from dataclasses import dataclass

PROVIDERS = ("geo-alpha", "geo-beta", "geo-gamma")


@dataclass(frozen=True)
class GeoPoint:
    latitude: float
    longitude: float
    label: str


@dataclass(frozen=True)
class Station:
    station_id: str
    name: str


@dataclass(frozen=True)
class CrewAnswer:
    station_id: str
    crew_id: str
    eta_minutes: int


class ProviderError(Exception):
    pass


class DispatchTimeoutError(Exception):
    """The dispatch service timed out; the dispatch may or may not have happened."""


class GeocodingService:
    """One billed request per call; cancelling the awaiting task closes the request."""

    # Fixed answers: alpha is slowest, beta fastest, gamma always fails.
    _delay = {"geo-alpha": 0.4, "geo-beta": 0.1, "geo-gamma": 0.05}

    async def geocode(self, provider: str, address: str) -> GeoPoint:
        await asyncio.sleep(self._delay[provider])
        if provider == "geo-gamma":
            raise ProviderError("geo-gamma unavailable")
        return GeoPoint(52.0907, 5.1214, f"{address} ({provider})")


class StationDirectory:
    def nearest_stations(self, point: GeoPoint, count: int) -> list[Station]:
        return [Station(f"station-{i}", f"Station {i}") for i in range(1, count + 1)]


class RosteringService:
    _delay = {"station-1": 0.3, "station-2": 0.1, "station-3": 0.2, "station-4": 2.0, "station-5": 3.0}

    def __init__(self) -> None:
        self.withdrawn: list[tuple[str, str]] = []

    async def request_crew(self, station_id: str, incident_number: str, point: GeoPoint) -> CrewAnswer:
        await asyncio.sleep(self._delay[station_id])
        return CrewAnswer(station_id, f"crew-{station_id[-1]}", int(self._delay[station_id] * 10) + 4)

    async def withdraw_request(self, station_id: str, incident_number: str) -> None:
        """Idempotent: frees the crew held for this incident, whatever the request state."""
        self.withdrawn.append((station_id, incident_number))


class DispatchService:
    """Drops repeats of a reference. First call per reference times out after dispatching."""

    def __init__(self, timeout_after_dispatch: bool = True) -> None:
        self.dispatched: dict[str, str] = {}  # reference -> crew
        self.calls: list[str] = []
        self._timeout_after_dispatch = timeout_after_dispatch

    async def dispatch(self, reference: str, crew_id: str, incident_number: str) -> None:
        first = reference not in self.dispatched
        self.calls.append(reference)
        if first:
            self.dispatched[reference] = crew_id
            if self._timeout_after_dispatch:
                raise DispatchTimeoutError(reference)
