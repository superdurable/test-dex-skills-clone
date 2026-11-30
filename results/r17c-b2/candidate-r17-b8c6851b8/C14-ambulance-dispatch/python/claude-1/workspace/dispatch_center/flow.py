"""Ambulance dispatch Flow: locate (race 3 providers) -> request 5 crews, take
the first 2 -> dispatch both exactly once."""
from __future__ import annotations

from dataclasses import dataclass
from datetime import timedelta

from dex import (
    AsyncContext, Attribute, Channel, Context, Flow, PersistenceSchema,
    RetryPolicy, Step, StepDecision, StepList, StepMovement, StepOptions, Wait,
    dead_end, force_fail, go_to, go_to_many, graceful_complete,
)

from . import services

PROVIDERS = ("atlas-geo", "beacon-maps", "compass-locate")
CREW_SLOTS = 5


@dataclass(frozen=True)
class IncidentInput:
    incident_number: str
    address: str


@dataclass(frozen=True)
class LocateInput:
    incident_number: str
    address: str


@dataclass(frozen=True)
class Location:
    latitude: float
    longitude: float
    provider: str
    formatted_address: str


@dataclass(frozen=True)
class LocateFailure:
    provider: str
    error: str


@dataclass(frozen=True)
class CrewRequestInput:
    incident_number: str
    station_id: str
    latitude: float
    longitude: float


@dataclass(frozen=True)
class CrewAnswer:
    station_id: str
    crew_id: str
    arrival_estimate_minutes: int


@dataclass(frozen=True)
class CrewFailure:
    station_id: str
    error: str


@dataclass(frozen=True)
class DispatchInput:
    incident_number: str
    slot: int
    station_id: str
    crew_id: str
    arrival_estimate_minutes: int
    latitude: float
    longitude: float


@dataclass(frozen=True)
class DispatchedCrew:
    station_id: str
    crew_id: str
    arrival_estimate_minutes: int
    dispatch_number: str


@dataclass(frozen=True)
class IncidentResult:
    incident_number: str
    location: Location
    dispatched: list[DispatchedCrew]


# ---- state dispatchers read ----
STATUS = Attribute("status", str)
LOCATION = Attribute("location", Location)
DISPATCH_0 = Attribute("dispatch-0", DispatchedCrew)
DISPATCH_1 = Attribute("dispatch-1", DispatchedCrew)
DISPATCH_ATTRS = (DISPATCH_0, DISPATCH_1)
FAILURE = Attribute("failure", str)

LOCATED = Channel("located", Location)
LOCATE_FAILED = Channel("locate-failed", LocateFailure)
CREWS = Channel("crew-answers", CrewAnswer)
CREW_FAILED = Channel("crew-failed", CrewFailure)
DISPATCHED = Channel("dispatched", DispatchedCrew)


# ---- Step 1: fan out ----
class BeginIncident(Step[IncidentInput]):
    def __init__(self, locates: list["LocateStep"], await_location: "AwaitLocation") -> None:
        self.locates = locates
        self.await_location = await_location

    def execute(self, context: Context, input: IncidentInput) -> StepDecision:
        STATUS.set(context, "locating")
        li = LocateInput(input.incident_number, input.address)
        return go_to_many(
            *[StepMovement.of(s, li) for s in self.locates],
            StepMovement.of(self.await_location, None),
        )


# ---- Geocoding: one Step per provider, own retries and give-up ----
class LocateGaveUp(Step[LocateInput]):
    """Failure route of a provider that keeps failing: give up on it only."""

    def __init__(self, provider: str) -> None:
        self.provider = provider

    def get_step_type(self) -> str:
        return "LocateGaveUp_" + self.provider.replace("-", "_")

    def execute(self, context: Context, input: LocateInput) -> StepDecision:
        err = context.recovery_error
        LOCATE_FAILED.publish(
            context, LocateFailure(self.provider, err.detail if err else "failed")
        )
        return dead_end()


class LocateStep(Step[LocateInput]):
    def __init__(self, provider: str) -> None:
        self.provider = provider
        self.gave_up = LocateGaveUp(provider)

    def get_step_type(self) -> str:
        return "Locate_" + self.provider.replace("-", "_")

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=4),
            heartbeat_timeout=timedelta(minutes=5),
            execute_retry=RetryPolicy(
                initial_interval=timedelta(seconds=2),
                backoff_coefficient=2.0,
                maximum_attempts=3,
            ),
        ).on_execute_failure_proceed_to(self.gave_up)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: LocateInput
    ) -> StepDecision:
        try:
            data = await services.cancellable(
                context,
                services.post(
                    f"/geocoding/{self.provider}/locate",
                    {"address": input.address, "incident_number": input.incident_number},
                    timeout_s=180,
                ),
            )
        except services.Cancelled:
            return dead_end()
        LOCATED.publish(
            context,
            Location(
                float(data["latitude"]), float(data["longitude"]),
                str(data.get("provider", self.provider)),
                str(data.get("formatted_address", "")),
            ),
        )
        return dead_end()


class AwaitLocation(Step[None]):
    """Takes the first location; withdraws the other lookups. All three failed -> fail."""

    def __init__(self) -> None:
        self.locates: list[LocateStep] = []
        self.find_stations: "FindStations | None" = None

    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.any_of(LOCATED.for_one(), LOCATE_FAILED.for_n(len(PROVIDERS)))

    def execute(self, context: Context, input: None) -> StepDecision:
        found = LOCATED.results(context)
        if not found:
            STATUS.set(context, "failed: address could not be located")
            FAILURE.set(context, "all geocoding providers failed")
            return force_fail("all geocoding providers failed")
        loc = found[0]
        LOCATION.set(context, loc)
        STATUS.set(context, "requesting crews")
        assert self.find_stations is not None
        return go_to(self.find_stations, loc).with_canceling_steps(*self.locates)


# ---- Stations and crews ----
class CrewGaveUp(Step[CrewRequestInput]):
    def __init__(self, slot: int) -> None:
        self.slot = slot

    def get_step_type(self) -> str:
        return f"CrewGaveUp{self.slot}"

    def execute(self, context: Context, input: CrewRequestInput) -> StepDecision:
        err = context.recovery_error
        CREW_FAILED.publish(
            context, CrewFailure(input.station_id, err.detail if err else "failed")
        )
        return dead_end()


class RequestCrew(Step[CrewRequestInput]):
    def __init__(self, slot: int) -> None:
        self.slot = slot
        self.gave_up = CrewGaveUp(slot)

    def get_step_type(self) -> str:
        return f"RequestCrew{self.slot}"

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=6),
            heartbeat_timeout=timedelta(minutes=7),
            execute_retry=RetryPolicy(
                initial_interval=timedelta(seconds=2),
                backoff_coefficient=2.0,
                maximum_attempts=3,
            ),
        ).on_execute_failure_proceed_to(self.gave_up)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: CrewRequestInput
    ) -> StepDecision:
        try:
            data = await services.cancellable(
                context,
                services.post(
                    f"/rostering/stations/{input.station_id}/crew-requests",
                    {
                        "incident_number": input.incident_number,
                        "latitude": input.latitude,
                        "longitude": input.longitude,
                    },
                    timeout_s=300,
                ),
            )
        except services.Cancelled:
            return dead_end()  # connection closed -> request withdrawn
        CREWS.publish(
            context,
            CrewAnswer(
                input.station_id, str(data["crew_id"]), int(data["arrival_estimate_minutes"])
            ),
        )
        return dead_end()


class FindStations(Step[Location]):
    def __init__(self, incident_number_unused: None = None) -> None:
        self.requests: list[RequestCrew] = []
        self.await_crews: "AwaitCrews | None" = None

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(seconds=30))

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: Location
    ) -> StepDecision:
        data = await services.get(
            "/stations/nearest",
            {"latitude": input.latitude, "longitude": input.longitude},
            timeout_s=20,
        )
        stations = [s["station_id"] for s in data["stations"]][:CREW_SLOTS]
        incident = context.flow_id
        movements = [
            StepMovement.of(
                self.requests[i],
                CrewRequestInput(incident, sid, input.latitude, input.longitude),
            )
            for i, sid in enumerate(stations)
        ]
        assert self.await_crews is not None
        return go_to_many(
            *movements, StepMovement.of(self.await_crews, AwaitCrewsInput(len(stations)))
        )


@dataclass(frozen=True)
class AwaitCrewsInput:
    station_count: int


class AwaitCrews(Step[AwaitCrewsInput]):
    """First two answers win; every other crew request is withdrawn at once."""

    def __init__(self) -> None:
        self.expected = CREW_SLOTS
        self.requests: list[RequestCrew] = []
        self.dispatch: "DispatchCrew | None" = None
        self.await_dispatch: "AwaitDispatches | None" = None

    def wait_for(self, context: Context, input: AwaitCrewsInput) -> Wait:
        # Two answers needed; impossible once fewer than 2 requests can still answer.
        give_up = max(input.station_count - 1, 1)
        return Wait.any_of(CREWS.for_n(2), CREW_FAILED.at_least(give_up))

    def execute(self, context: Context, input: AwaitCrewsInput) -> StepDecision:
        crews = CREWS.results(context)
        if len(crews) < 2:
            STATUS.set(context, "failed: not enough crews")
            FAILURE.set(context, "fewer than two stations could provide a crew")
            return force_fail("fewer than two stations could provide a crew")
        loc = LOCATION.get(context)
        STATUS.set(context, "dispatching")
        assert self.dispatch is not None and self.await_dispatch is not None
        moves = [
            StepMovement.of(
                self.dispatch,
                DispatchInput(
                    context.flow_id, i, c.station_id, c.crew_id,
                    c.arrival_estimate_minutes, loc.latitude, loc.longitude,
                ),
            )
            for i, c in enumerate(crews[:2])
        ]
        moves.append(StepMovement.of(self.await_dispatch, None))
        return go_to_many(*moves).with_canceling_steps(*self.requests)


# ---- Dispatch: idempotent by reference ----
class DispatchFailed(Step[DispatchInput]):
    def execute(self, context: Context, input: DispatchInput) -> StepDecision:
        STATUS.set(context, f"failed: could not dispatch {input.crew_id}")
        FAILURE.set(context, f"dispatch of {input.crew_id} failed")
        return force_fail(f"dispatch of {input.crew_id} failed")


class DispatchCrew(Step[DispatchInput]):
    def __init__(self) -> None:
        self.failed = DispatchFailed()

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=60),
            execute_retry=RetryPolicy(
                initial_interval=timedelta(seconds=1),
                backoff_coefficient=2.0,
                maximum_interval=timedelta(seconds=30),
                total_duration=timedelta(minutes=30),
            ),
        ).on_execute_failure_proceed_to(self.failed)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: DispatchInput
    ) -> StepDecision:
        # Same reference on every attempt/overlap: the service drops repeats,
        # so a crew is never dispatched twice, even after a 504 after apply.
        data = await services.post(
            "/dispatch/crews",
            {
                "reference": f"{input.incident_number}:{input.station_id}:{input.crew_id}",
                "incident_number": input.incident_number,
                "station_id": input.station_id,
                "crew_id": input.crew_id,
                "latitude": input.latitude,
                "longitude": input.longitude,
            },
            timeout_s=30,
        )
        crew = DispatchedCrew(
            input.station_id, input.crew_id, input.arrival_estimate_minutes,
            str(data["dispatch_number"]),
        )
        DISPATCH_ATTRS[input.slot].set(context, crew)
        DISPATCHED.publish(context, crew)
        return dead_end()


class AwaitDispatches(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(DISPATCHED.for_n(2))

    def execute(self, context: Context, input: None) -> StepDecision:
        crews = sorted(DISPATCHED.results(context), key=lambda c: c.crew_id)
        STATUS.set(context, "dispatched")
        return graceful_complete(
            IncidentResult(context.flow_id, LOCATION.get(context), list(crews))
        )


class AmbulanceDispatchFlow(Flow[IncidentInput]):
    def __init__(self) -> None:
        self.locates = [LocateStep(p) for p in PROVIDERS]
        self.await_location = AwaitLocation()
        self.requests = [RequestCrew(i) for i in range(CREW_SLOTS)]
        self.await_crews = AwaitCrews()
        self.find_stations = FindStations()
        self.dispatch = DispatchCrew()
        self.await_dispatch = AwaitDispatches()
        self.begin = BeginIncident(self.locates, self.await_location)

        self.await_location.locates = self.locates
        self.await_location.find_stations = self.find_stations
        self.find_stations.requests = self.requests
        self.find_stations.await_crews = self.await_crews
        self.await_crews.requests = self.requests
        self.await_crews.dispatch = self.dispatch
        self.await_crews.await_dispatch = self.await_dispatch

    def get_steps(self) -> StepList[IncidentInput]:
        others: list[Step] = [
            *self.locates, *[l.gave_up for l in self.locates], self.await_location,
            self.find_stations, *self.requests, *[r.gave_up for r in self.requests],
            self.await_crews, self.dispatch, self.dispatch.failed, self.await_dispatch,
        ]
        return StepList.start_step(self.begin).other_steps(*others)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            STATUS, LOCATION, DISPATCH_0, DISPATCH_1, FAILURE,
            LOCATED, LOCATE_FAILED, CREWS, CREW_FAILED, DISPATCHED,
        )
