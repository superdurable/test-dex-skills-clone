"""Ambulance dispatch process built on Dex.

Steps: LocateAddress -> FindStations -> RequestCrews -> DispatchCrew (x2) -> done.
"""
from __future__ import annotations

import asyncio
import os
from dataclasses import dataclass, field
from datetime import timedelta

import httpx

from dex import (
    AsyncContext, Attribute, Context, Flow, PersistenceSchema, RetryPolicy, Step,
    StepDecision, StepList, StepOptions, Timer, Wait, force_fail, go_to,
    graceful_complete,
)

PROVIDERS = ("atlas-geo", "beacon-maps", "compass-locate")
PROVIDER_ATTEMPTS = 3          # a provider failing this many times in a row is given up on
PROVIDER_BACKOFF_S = 2.0
LOCATE_ROUNDS = 5              # rounds in which all providers were given up on
LOCATE_ROUND_PAUSE = timedelta(seconds=30)
LOOKUP_TIMEOUT_S = 190.0       # documented: a lookup answers within 3 minutes
CREW_TIMEOUT_S = 310.0         # documented: a crew request answers within 5 minutes
CREWS_NEEDED = 2


def base_url() -> str:
    return os.environ["DEX_TEST_SERVICES_URL"].rstrip("/")


@dataclass(frozen=True)
class IncidentRequest:
    incident_number: str
    address: str


@dataclass(frozen=True)
class Location:
    latitude: float
    longitude: float
    provider: str
    formatted_address: str


@dataclass(frozen=True)
class Crew:
    station_id: str
    crew_id: str
    arrival_estimate_minutes: int


@dataclass(frozen=True)
class Located:
    request: IncidentRequest
    location: Location


@dataclass(frozen=True)
class LocateRetry:
    request: IncidentRequest
    round: int


@dataclass(frozen=True)
class StationsFound:
    request: IncidentRequest
    location: Location
    station_ids: list[str] = field(default_factory=list)


@dataclass(frozen=True)
class CrewsChosen:
    request: IncidentRequest
    location: Location
    crews: list[Crew] = field(default_factory=list)
    index: int = 0


@dataclass(frozen=True)
class DispatchedCrew:
    station_id: str
    crew_id: str
    arrival_estimate_minutes: int
    dispatch_number: str
    reference: str


@dataclass(frozen=True)
class IncidentOutcome:
    incident_number: str
    status: str
    location: Location | None = None
    dispatched: list[DispatchedCrew] = field(default_factory=list)


# Dispatcher-visible state
STATUS = Attribute("status", str)
LOCATION = Attribute("location", Location)
STATIONS = Attribute("stations-asked", list[str])
CREWS_ANSWERED = Attribute("crews-answered", list[Crew])
DISPATCHED = Attribute("dispatched-crews", list[DispatchedCrew])


# ---------------------------------------------------------------- locate
async def _lookup(provider: str, req: IncidentRequest) -> Location:
    """One provider with bounded retries. Raises when the provider is given up on."""
    last: Exception | None = None
    for attempt in range(PROVIDER_ATTEMPTS):
        if attempt:
            await asyncio.sleep(PROVIDER_BACKOFF_S * attempt)
        try:
            # The connection is open (and billed) only for the life of this block;
            # cancelling the task closes it.
            async with httpx.AsyncClient(timeout=LOOKUP_TIMEOUT_S) as http:
                r = await http.post(
                    f"{base_url()}/geocoding/{provider}/locate",
                    json={"address": req.address, "incident_number": req.incident_number},
                )
            if r.status_code == 200:
                d = r.json()
                return Location(float(d["latitude"]), float(d["longitude"]),
                                d.get("provider", provider), d.get("formatted_address", ""))
            last = RuntimeError(f"{provider}: HTTP {r.status_code}")
        except httpx.HTTPError as e:
            last = e
    raise RuntimeError(f"{provider} given up on: {last}")


# dex:group group-id:locate group-label:"Locate address"
# dex:explanation text:"Ask three geocoding providers at once; the first answer wins and the other lookups are closed."
class LocateAddress(Step[IncidentRequest]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=15),
            heartbeat_timeout=timedelta(minutes=16),
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: IncidentRequest
    ) -> StepDecision:
        STATUS.set(context, "locating")
        found = await _locate(input)
        if found is not None:
            LOCATION.set(context, found)
            STATUS.set(context, "located")
            return go_to(FindStations, Located(input, found))
        STATUS.set(context, "locating: all providers failing, will retry")
        return go_to(LocatePause, LocateRetry(input, 1))


async def _locate(req: IncidentRequest) -> Location | None:
    tasks = [asyncio.create_task(_lookup(p, req)) for p in PROVIDERS]
    found: Location | None = None
    try:
        pending = set(tasks)
        while pending and found is None:
            done, pending = await asyncio.wait(pending, return_when=asyncio.FIRST_COMPLETED)
            for t in done:
                if t.exception() is None and found is None:
                    found = t.result()
    finally:
        # End every other lookup right away (closes its connection, stops billing).
        for t in tasks:
            if not t.done():
                t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
    return found


# dex:group group-id:locate group-label:"Locate address"
# dex:explanation text:"Wait, then retry the lookups after every provider was given up on."
class LocatePause(Step[LocateRetry]):
    def wait_for(self, context: Context, input: LocateRetry) -> Wait:
        return Wait.until(Timer.by_duration(LOCATE_ROUND_PAUSE))

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: LocateRetry
    ) -> StepDecision:
        found = await _locate(input.request)
        if found is not None:
            LOCATION.set(context, found)
            STATUS.set(context, "located")
            return go_to(FindStations, Located(input.request, found))
        if input.round + 1 >= LOCATE_ROUNDS:
            STATUS.set(context, "failed: address could not be located")
            return force_fail("all geocoding providers failed")
        STATUS.set(context, "locating: all providers failing, will retry")
        return go_to(LocatePause, LocateRetry(input.request, input.round + 1))


# ---------------------------------------------------------------- stations
# dex:group group-id:stations group-label:"Stations"
# dex:explanation text:"Get the five nearest ambulance stations."
class FindStations(Step[Located]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_retry=RetryPolicy(maximum_attempts=10))

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: Located
    ) -> StepDecision:
        async with httpx.AsyncClient(timeout=30) as http:
            r = await http.get(f"{base_url()}/stations/nearest", params={
                "latitude": input.location.latitude, "longitude": input.location.longitude})
            r.raise_for_status()
        ids = [s["station_id"] for s in r.json()["stations"]][:5]
        STATIONS.set(context, ids)
        STATUS.set(context, "requesting crews")
        return go_to(RequestCrews, StationsFound(input.request, input.location, ids))


# ---------------------------------------------------------------- crews
async def _ask(station_id: str, inp: StationsFound) -> Crew:
    # Open request = crew held; closing the connection (cancel) withdraws it.
    async with httpx.AsyncClient(timeout=CREW_TIMEOUT_S) as http:
        r = await http.post(
            f"{base_url()}/rostering/stations/{station_id}/crew-requests",
            json={"incident_number": inp.request.incident_number,
                  "latitude": inp.location.latitude, "longitude": inp.location.longitude})
        r.raise_for_status()
    d = r.json()
    return Crew(d["station_id"], d["crew_id"], int(d["arrival_estimate_minutes"]))


# dex:group group-id:crews group-label:"Crews"
# dex:explanation text:"Ask five stations for a crew; keep the first two answers and withdraw the rest."
class RequestCrews(Step[StationsFound]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=8),
            heartbeat_timeout=timedelta(minutes=9),
            execute_retry=RetryPolicy(maximum_attempts=10),
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: StationsFound
    ) -> StepDecision:
        tasks = [asyncio.create_task(_ask(s, input)) for s in input.station_ids]
        answers: list[Crew] = []
        try:
            pending = set(tasks)
            while pending and len(answers) < CREWS_NEEDED:
                done, pending = await asyncio.wait(pending, return_when=asyncio.FIRST_COMPLETED)
                for t in done:
                    # Only the first two answers count; later ones are ignored.
                    if t.exception() is None and len(answers) < CREWS_NEEDED:
                        answers.append(t.result())
        finally:
            # Withdraw all outstanding requests so those crews stay free.
            for t in tasks:
                if not t.done():
                    t.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
        if len(answers) < CREWS_NEEDED:
            raise RuntimeError("fewer than two stations answered; retrying")
        CREWS_ANSWERED.set(context, answers)
        STATUS.set(context, "dispatching")
        return go_to(DispatchCrew, CrewsChosen(input.request, input.location, answers, 0))


# ---------------------------------------------------------------- dispatch
# dex:group group-id:dispatch group-label:"Dispatch"
# dex:explanation text:"Dispatch one chosen crew with a stable reference so it is never dispatched twice."
class DispatchCrew(Step[CrewsChosen]):
    """Dispatches crews[index], then itself for the next one."""

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=2),
            execute_retry=RetryPolicy(maximum_attempts=20),
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: CrewsChosen
    ) -> StepDecision:
        crew = input.crews[input.index]
        # Stable business-derived reference: same on every retry, so the dispatch
        # service drops repeats and the crew is never dispatched twice.
        reference = f"{input.request.incident_number}:{crew.station_id}:{crew.crew_id}"
        async with httpx.AsyncClient(timeout=30) as http:
            r = await http.post(f"{base_url()}/dispatch/crews", json={
                "reference": reference,
                "incident_number": input.request.incident_number,
                "station_id": crew.station_id, "crew_id": crew.crew_id,
                "latitude": input.location.latitude, "longitude": input.location.longitude})
        if r.status_code != 200:
            # 504 may have applied; the retry reuses the reference, which is safe.
            raise RuntimeError(f"dispatch HTTP {r.status_code}")
        d = r.json()
        done = list(DISPATCHED.get(context) or [])
        if all(x.crew_id != crew.crew_id for x in done):
            done.append(DispatchedCrew(crew.station_id, crew.crew_id,
                                       crew.arrival_estimate_minutes,
                                       d["dispatch_number"], reference))
        DISPATCHED.set(context, done)
        nxt = input.index + 1
        if nxt < len(input.crews):
            return go_to(DispatchCrew, CrewsChosen(input.request, input.location, input.crews, nxt))
        STATUS.set(context, "dispatched")
        return graceful_complete(IncidentOutcome(
            input.request.incident_number, "dispatched", input.location, done))


class IncidentDispatchFlow(Flow[IncidentRequest]):
    def __init__(self) -> None:
        self.locate_address = LocateAddress()
        self.locate_pause = LocatePause()
        self.find_stations = FindStations()
        self.request_crews = RequestCrews()
        self.dispatch_crew = DispatchCrew()

    def get_steps(self) -> StepList[IncidentRequest]:
        return StepList.start_step(self.locate_address).other_steps(
            self.locate_pause, self.find_stations, self.request_crews, self.dispatch_crew)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATUS, LOCATION, STATIONS, CREWS_ANSWERED, DISPATCHED)


INCIDENT_FLOW = IncidentDispatchFlow()
