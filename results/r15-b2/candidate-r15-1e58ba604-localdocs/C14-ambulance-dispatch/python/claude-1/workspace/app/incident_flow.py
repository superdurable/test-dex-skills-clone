"""Ambulance dispatch for one incident: locate the address, ask the five nearest
stations for a crew, dispatch the first two crews that answer."""
import asyncio
import os
from dataclasses import dataclass
from datetime import timedelta
from typing import Any

import httpx

from dex import (
    AsyncContext, Attribute, Context, Channel, Flow, PersistenceSchema, RetryPolicy, Step,
    StepDecision, StepList, StepMovement, StepOptions, Wait, dead_end, force_fail,
    go_to, go_to_many, graceful_complete,
)

PROVIDERS = ("atlas-geo", "beacon-maps", "compass-locate")
STATION_COUNT = 5
CREWS_NEEDED = 2


# ---------------------------------------------------------------- payloads
@dataclass(frozen=True)
class IncidentInput:
    incident_number: str
    address: str


@dataclass(frozen=True)
class LocateJob:
    incident_number: str
    address: str
    provider: str


@dataclass(frozen=True)
class Location:
    provider: str
    latitude: float
    longitude: float
    formatted_address: str


@dataclass(frozen=True)
class GiveUp:
    name: str


@dataclass(frozen=True)
class Located:
    incident_number: str
    latitude: float
    longitude: float


@dataclass(frozen=True)
class StationJob:
    incident_number: str
    station_id: str
    latitude: float
    longitude: float


@dataclass(frozen=True)
class CrewAnswer:
    station_id: str
    crew_id: str
    arrival_estimate_minutes: float


@dataclass(frozen=True)
class DispatchJob:
    incident_number: str
    slot: int
    station_id: str
    crew_id: str
    arrival_estimate_minutes: float
    latitude: float
    longitude: float


@dataclass(frozen=True)
class DispatchedCrew:
    station_id: str
    crew_id: str
    arrival_estimate_minutes: float
    dispatch_number: str


@dataclass(frozen=True)
class IncidentOutcome:
    incident_number: str
    location: Location
    dispatched: list[DispatchedCrew]


# ------------------------------------------------------------ persistence
STATUS = Attribute("status", str)  # locating | finding_crews | dispatching | dispatched | location_failed | no_crews
LOCATION = Attribute("location", Location)
STATIONS = Attribute("stations-asked", list[str])
DISPATCH_1 = Attribute("dispatch-1", DispatchedCrew)
DISPATCH_2 = Attribute("dispatch-2", DispatchedCrew)

LOCATIONS = Channel("locations", Location)
LOCATE_GIVE_UPS = Channel("locate-give-ups", GiveUp)
CREW_ANSWERS = Channel("crew-answers", CrewAnswer)
CREW_FAILURES = Channel("crew-failures", GiveUp)
DISPATCHED = Channel("dispatched", DispatchedCrew)


# ---------------------------------------------------------------- http
def _base() -> str:
    return os.environ["DEX_TEST_SERVICES_URL"].rstrip("/")


async def call(context: AsyncContext, method: str, path: str, *, timeout_s: float,
               json: dict[str, Any] | None = None,
               params: dict[str, Any] | None = None) -> dict[str, Any] | None:
    """One HTTP call that is closed as soon as Dex asks this Step to cancel.

    Returns None when canceled. Raises on any non-200 so Dex retries.
    """
    async with httpx.AsyncClient(timeout=timeout_s) as http:
        task = asyncio.ensure_future(http.request(method, _base() + path, json=json, params=params))
        ticks = 0
        try:
            while True:
                done, _ = await asyncio.wait({task}, timeout=1.0)
                if done:
                    break
                if context.is_cancellation_requested():
                    task.cancel()
                    await asyncio.gather(task, return_exceptions=True)
                    return None
                ticks += 1
                if ticks % 15 == 0:
                    await context.heartbeat(ticks)
        except asyncio.CancelledError:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            raise
        response = task.result()
    if response.status_code != 200:
        raise RuntimeError(f"{method} {path} -> HTTP {response.status_code}: {response.text[:200]}")
    return response.json()


# ------------------------------------------------------------------ steps
# dex:group group-id:locate group-label:"Locate address"
# dex:explanation text:"Start the three geocoding lookups in parallel and wait for the first location."
class StartIncident(Step[IncidentInput]):
    def execute(self, context: Context, input: IncidentInput) -> StepDecision:  # type: ignore[override]
        STATUS.set(context, "locating")
        return go_to_many(
            *[StepMovement.of(LocateAddress, LocateJob(input.incident_number, input.address, p))
              for p in PROVIDERS],
            StepMovement.of(AwaitLocation, input),
        )


# dex:group group-id:locate group-label:"Locate address"
# dex:explanation text:"One geocoding provider lookup; the connection is closed when canceled."
class LocateAddress(Step[LocateJob]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=5),
            heartbeat_timeout=timedelta(minutes=2),
            execute_retry=RetryPolicy(maximum_attempts=4, total_duration=timedelta(minutes=30)),
        ).on_execute_failure_proceed_to(GiveUpOnProvider)

    async def execute(self, context: AsyncContext, input: LocateJob) -> StepDecision:  # type: ignore[override]
        body = await call(
            context, "POST", f"/geocoding/{input.provider}/locate", timeout_s=200,
            json={"address": input.address, "incident_number": input.incident_number})
        if body is None:
            return dead_end()
        LOCATIONS.publish(context, Location(
            provider=body["provider"], latitude=body["latitude"],
            longitude=body["longitude"], formatted_address=body["formatted_address"]))
        return dead_end()


# dex:group group-id:locate group-label:"Locate address"
# dex:explanation text:"A provider that keeps failing is given up on; the others still count."
class GiveUpOnProvider(Step[LocateJob]):
    def execute(self, context: Context, input: LocateJob) -> StepDecision:  # type: ignore[override]
        LOCATE_GIVE_UPS.publish(context, GiveUp(input.provider))
        return dead_end()


# dex:group group-id:locate group-label:"Locate address"
# dex:explanation text:"Use the first location returned and cancel the other lookups."
class AwaitLocation(Step[IncidentInput]):
    def wait_for(self, context: Context, input: IncidentInput) -> Wait:  # type: ignore[override]
        return Wait.any_of(LOCATIONS.for_one(), LOCATE_GIVE_UPS.for_n(len(PROVIDERS)))

    def execute(self, context: Context, input: IncidentInput) -> StepDecision:  # type: ignore[override]
        found = LOCATIONS.results(context)
        if not found:
            STATUS.set(context, "location_failed")
            return force_fail("every geocoding provider failed")
        loc = found[0]
        LOCATION.set(context, loc)
        STATUS.set(context, "finding_crews")
        return go_to(FindStations, Located(input.incident_number, loc.latitude, loc.longitude)
                     ).with_canceling_steps(LocateAddress)


# dex:group group-id:crews group-label:"Request crews"
# dex:explanation text:"Ask the station directory for the five nearest stations and request a crew from each."
class FindStations(Step[Located]):
    async def execute(self, context: AsyncContext, input: Located) -> StepDecision:  # type: ignore[override]
        body = await call(context, "GET", "/stations/nearest", timeout_s=30,
                          params={"latitude": input.latitude, "longitude": input.longitude})
        if body is None:
            return dead_end()
        ids = [s["station_id"] for s in body["stations"]][:STATION_COUNT]
        STATIONS.set(context, ids)
        return go_to_many(
            *[StepMovement.of(RequestCrew, StationJob(input.incident_number, sid,
                                                      input.latitude, input.longitude))
              for sid in ids],
            StepMovement.of(AwaitCrews, input),
        )


# dex:group group-id:crews group-label:"Request crews"
# dex:explanation text:"One station's crew request; withdrawn by closing the connection when canceled."
class RequestCrew(Step[StationJob]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=6),
            heartbeat_timeout=timedelta(minutes=2),
            execute_retry=RetryPolicy(maximum_attempts=4, total_duration=timedelta(minutes=30)),
        ).on_execute_failure_proceed_to(StationUnreachable)

    async def execute(self, context: AsyncContext, input: StationJob) -> StepDecision:  # type: ignore[override]
        body = await call(
            context, "POST", f"/rostering/stations/{input.station_id}/crew-requests", timeout_s=330,
            json={"incident_number": input.incident_number,
                  "latitude": input.latitude, "longitude": input.longitude})
        if body is None:
            return dead_end()
        CREW_ANSWERS.publish(context, CrewAnswer(
            body["station_id"], body["crew_id"], body["arrival_estimate_minutes"]))
        return dead_end()


# dex:group group-id:crews group-label:"Request crews"
# dex:explanation text:"A station whose request keeps failing counts as no answer."
class StationUnreachable(Step[StationJob]):
    def execute(self, context: Context, input: StationJob) -> StepDecision:  # type: ignore[override]
        CREW_FAILURES.publish(context, GiveUp(input.station_id))
        return dead_end()


# dex:group group-id:crews group-label:"Request crews"
# dex:explanation text:"As soon as two stations answered: dispatch both crews and withdraw the other requests."
class AwaitCrews(Step[Located]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_load_channels=(CREW_ANSWERS,))

    def wait_for(self, context: Context, input: Located) -> Wait:  # type: ignore[override]
        # Fewer than two can ever answer once four stations have failed.
        return Wait.any_of(CREW_ANSWERS.for_n(CREWS_NEEDED),
                           CREW_FAILURES.for_n(STATION_COUNT - CREWS_NEEDED + 1))

    def execute(self, context: Context, input: Located) -> StepDecision:  # type: ignore[override]
        answers = list(CREW_ANSWERS.results(context))
        if not answers:  # failures won: dispatch the crew that did answer, if any
            answers = [m.value for m in CREW_ANSWERS.pending_messages(context)]
        answers = answers[:CREWS_NEEDED]
        if not answers:
            STATUS.set(context, "no_crews")
            return force_fail("no station could provide a crew")
        STATUS.set(context, "dispatching")
        movements = [
            StepMovement.of(DispatchCrew, DispatchJob(
                input.incident_number, i + 1, a.station_id, a.crew_id,
                a.arrival_estimate_minutes, input.latitude, input.longitude))
            for i, a in enumerate(answers)
        ]
        movements.append(StepMovement.of(AwaitDispatches, len(answers)))
        return go_to_many(*movements).with_canceling_steps(RequestCrew)


# dex:group group-id:dispatch group-label:"Dispatch"
# dex:explanation text:"Dispatch one crew with a reference derived from incident and crew, so it is never dispatched twice."
class DispatchCrew(Step[DispatchJob]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(minutes=2),
                           heartbeat_timeout=timedelta(minutes=2))

    async def execute(self, context: AsyncContext, input: DispatchJob) -> StepDecision:  # type: ignore[override]
        # Same reference on every retry; a 504 after apply just retries and gets the original result.
        reference = f"{input.incident_number}:{input.station_id}:{input.crew_id}"
        body = await call(
            context, "POST", "/dispatch/crews", timeout_s=60,
            json={"reference": reference, "incident_number": input.incident_number,
                  "station_id": input.station_id, "crew_id": input.crew_id,
                  "latitude": input.latitude, "longitude": input.longitude})
        if body is None:
            return dead_end()
        crew = DispatchedCrew(input.station_id, input.crew_id,
                              input.arrival_estimate_minutes, body["dispatch_number"])
        (DISPATCH_1 if input.slot == 1 else DISPATCH_2).set(context, crew)
        DISPATCHED.publish(context, crew)
        return dead_end()


# dex:group group-id:dispatch group-label:"Dispatch"
# dex:explanation text:"Wait until every selected crew is dispatched and finish the incident."
class AwaitDispatches(Step[int]):
    def wait_for(self, context: Context, input: int) -> Wait:  # type: ignore[override]
        return Wait.until(DISPATCHED.for_n(input))

    def execute(self, context: Context, input: int) -> StepDecision:  # type: ignore[override]
        STATUS.set(context, "dispatched")
        return graceful_complete("dispatched")


class IncidentDispatchFlow(Flow[IncidentInput]):
    def __init__(self) -> None:
        self.start_incident = StartIncident()
        self.locate_address = LocateAddress()
        self.give_up_on_provider = GiveUpOnProvider()
        self.await_location = AwaitLocation()
        self.find_stations = FindStations()
        self.request_crew = RequestCrew()
        self.station_unreachable = StationUnreachable()
        self.await_crews = AwaitCrews()
        self.dispatch_crew = DispatchCrew()
        self.await_dispatches = AwaitDispatches()

    def get_steps(self) -> StepList[IncidentInput]:
        return StepList.start_step(self.start_incident).other_steps(
            self.locate_address, self.give_up_on_provider, self.await_location,
            self.find_stations, self.request_crew, self.station_unreachable,
            self.await_crews, self.dispatch_crew, self.await_dispatches)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            STATUS, LOCATION, STATIONS, DISPATCH_1, DISPATCH_2,
            LOCATIONS, LOCATE_GIVE_UPS, CREW_ANSWERS, CREW_FAILURES, DISPATCHED)
