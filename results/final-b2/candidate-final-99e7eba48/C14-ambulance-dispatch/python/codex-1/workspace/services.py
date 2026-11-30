"""Fixed-result, cancellable stand-ins for external services."""
import asyncio
from dataclasses import dataclass

@dataclass(frozen=True)
class Location:
    latitude: float
    longitude: float
    provider: str

@dataclass(frozen=True)
class Crew:
    station: str
    crew: str
    eta_minutes: int

async def geocode(provider: str, address: str) -> Location:
    await asyncio.sleep({"north": .03, "east": .08, "west": .12}[provider])
    return Location(47.6062, -122.3321, provider)

def nearest_stations(location: Location) -> list[str]:
    return ["station-1", "station-2", "station-3", "station-4", "station-5"]

async def request_crew(station: str) -> Crew:
    number = int(station.rsplit("-", 1)[1])
    await asyncio.sleep(number * .03)
    return Crew(station, f"crew-{number}", 4 + number)

# Represents a provider's deduplication, only for the lifetime of this demo process.
_dispatched: set[str] = set()
async def dispatch(crew: Crew, location: Location, reference: str) -> None:
    _dispatched.add(reference)
