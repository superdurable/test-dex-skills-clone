"""Stand-ins for the external services. Each returns fixed results; no real calls.

Every stub records its calls so tests and the controller can show what happened.
Optional per-provider delays and failures can be set to exercise races.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field

GEOCODING_PROVIDERS = ("northwind", "meridian", "atlas")
STATION_COUNT = 5


@dataclass(frozen=True)
class Location:
    latitude: float
    longitude: float
    formatted_address: str


@dataclass(frozen=True)
class Station:
    station_id: str
    name: str
    distance_km: float


@dataclass(frozen=True)
class CrewAnswer:
    station_id: str
    crew_id: str
    arrival_estimate_minutes: int


class DispatchServiceTimeout(Exception):
    """The dispatch service timed out; the dispatch may or may not have happened."""


@dataclass
class GeocodingProviders:
    """Three geocoding providers; a request is billed while it is open."""

    delays: dict[str, float] = field(
        default_factory=lambda: {"northwind": 0.2, "meridian": 0.4, "atlas": 0.6}
    )
    failing: set[str] = field(default_factory=set)
    open_requests: set[str] = field(default_factory=set)
    opened: list[str] = field(default_factory=list)
    ended: list[str] = field(default_factory=list)

    async def locate(self, provider: str, address: str) -> Location:
        self.opened.append(provider)
        self.open_requests.add(provider)
        try:
            await asyncio.sleep(self.delays[provider])
            if provider in self.failing:
                raise ConnectionError(f"{provider} is unavailable")
            return Location(52.0 + len(provider) / 100, 4.0, f"{address} ({provider})")
        finally:
            # Leaving the call, finished or cancelled, ends the billed request.
            self.open_requests.discard(provider)
            self.ended.append(provider)


@dataclass
class StationDirectory:
    async def nearest_stations(self, location: Location, count: int) -> list[Station]:
        return [
            Station(f"S{i}", f"Station {i}", 1.0 + i) for i in range(1, count + 1)
        ][:count]


@dataclass
class RosteringSystems:
    """Each station's rostering system answers by itself and never declines."""

    delays: dict[str, float] = field(
        default_factory=lambda: {f"S{i}": 0.2 * i for i in range(1, STATION_COUNT + 1)}
    )
    requested: list[str] = field(default_factory=list)
    withdrawn: list[str] = field(default_factory=list)

    async def request_crew(self, reference: str, station_id: str) -> CrewAnswer:
        self.requested.append(station_id)
        await asyncio.sleep(self.delays[station_id])
        return CrewAnswer(station_id, f"crew-{station_id}", 5 + len(station_id) * 3)

    async def withdraw_request(self, reference: str, station_id: str) -> None:
        """Idempotent: withdrawing twice, or an answered request, is harmless."""
        self.withdrawn.append(station_id)


@dataclass
class DispatchService:
    """Drops repeats of a reference. Can time out after it has dispatched."""

    timeouts_after_dispatch: int = 0
    dispatched: dict[str, str] = field(default_factory=dict)  # reference -> crew
    calls: list[str] = field(default_factory=list)

    async def dispatch_crew(self, reference: str, crew_id: str) -> None:
        self.calls.append(reference)
        self.dispatched.setdefault(reference, crew_id)
        if self.timeouts_after_dispatch > 0:
            self.timeouts_after_dispatch -= 1
            raise DispatchServiceTimeout(reference)


@dataclass
class Services:
    geocoding: GeocodingProviders = field(default_factory=GeocodingProviders)
    stations: StationDirectory = field(default_factory=StationDirectory)
    rostering: RosteringSystems = field(default_factory=RosteringSystems)
    dispatch: DispatchService = field(default_factory=DispatchService)
