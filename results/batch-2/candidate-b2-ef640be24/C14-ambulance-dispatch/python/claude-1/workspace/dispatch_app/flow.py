"""Ambulance dispatch for one incident: locate the address, ask the five nearest stations,
dispatch the first two crews that answer, and withdraw the rest."""
from __future__ import annotations

import asyncio
from dataclasses import dataclass
from datetime import timedelta
from typing import Any

from dex import (
    AsyncContext, Attribute, Context, Flow, Join, JoinRound, PersistenceSchema, RPCResult,
    RetryPolicy, Step, StepDecision, StepList, StepMovement, StepOptions, Wait, dead_end,
    force_fail, go_to, go_to_many, graceful_complete, rpc,
)

from .services import (
    PROVIDERS, DispatchService, GeocodingService, RosteringService, StationDirectory,
)

STATION_COUNT = 5
CREWS_NEEDED = 2


# --------------------------------------------------------------------------- types
@dataclass(frozen=True)
class IncidentRequest:
    incident_number: str
    address: str


@dataclass(frozen=True)
class Location:
    latitude: float
    longitude: float
    label: str
    provider: str


@dataclass(frozen=True)
class CrewOffer:
    station_id: str
    crew_id: str
    eta_minutes: int


@dataclass(frozen=True)
class DispatchedCrew:
    station_id: str
    crew_id: str
    eta_minutes: int
    reference: str


@dataclass(frozen=True)
class GeocodeInput:
    incident_number: str
    address: str
    provider: str


@dataclass(frozen=True)
class LocatedIncident:
    incident_number: str
    location: Location


@dataclass(frozen=True)
class CrewRequestInput:
    incident_number: str
    location: Location
    station_id: str
    round: JoinRound


@dataclass(frozen=True)
class AwaitCrewsInput:
    incident_number: str
    station_ids: list[str]
    round: JoinRound


@dataclass(frozen=True)
class DispatchInput:
    incident_number: str
    offer: CrewOffer
    round: JoinRound


@dataclass(frozen=True)
class WithdrawInput:
    incident_number: str
    station_ids: list[str]
    round: JoinRound


@dataclass(frozen=True)
class FinishInput:
    incident_number: str
    round: JoinRound


# --------------------------------------------------------------------------- state
STATUS = Attribute("incident-status", str)
LOCATION = Attribute("location", Location)
DISPATCHED = Attribute("dispatched-crews", list[DispatchedCrew])
REQUESTED_STATIONS = Attribute("requested-stations", list[str])
GEOCODE_FAILURES = Attribute("geocode-failed-providers", list[str])
STATION_FAILURES = Attribute("station-failures", list[str])
WITHDRAWN = Attribute("withdrawn-stations", list[str])
CREW_ANSWERS = Join("crew-answers", CrewOffer)
DISPATCH_RESULTS = Join("dispatch-results", str)

# A provider or station that keeps failing is given up on after three attempts.
OPEN_REQUEST_RETRY = RetryPolicy(
    initial_interval=timedelta(seconds=2), backoff_coefficient=2.0, maximum_attempts=3
)


async def _await_cancellable(context: AsyncContext, task: asyncio.Task[Any]) -> bool:
    """Wait for an open request. Returns False after closing it because the Step was cancelled."""
    ticks = 0
    try:
        while not task.done():
            await asyncio.wait({task}, timeout=1.0)
            if context.is_cancellation_requested():
                task.cancel()
                return False
            ticks += 1
            await context.heartbeat(ticks)
    except asyncio.CancelledError:
        task.cancel()
        raise
    return True


# --------------------------------------------------------------------------- steps
# dex:group group-id:locate group-label:"Locate address"
# dex:explanation text:"Ask all three geocoding providers for the caller's address at once."
class StartGeocoding(Step[IncidentRequest]):
    def execute(self, context: Context, input: IncidentRequest) -> StepDecision:
        STATUS.set(context, "locating")
        return go_to_many(
            StepMovement.of(GeocodeWithProvider, GeocodeInput(input.incident_number, input.address, PROVIDERS[0])),
            StepMovement.of(GeocodeWithProvider, GeocodeInput(input.incident_number, input.address, PROVIDERS[1])),
            StepMovement.of(GeocodeWithProvider, GeocodeInput(input.incident_number, input.address, PROVIDERS[2])),
        )


# dex:group group-id:locate group-label:"Locate address"
# dex:explanation text:"Query one provider; the first location found is kept and the other lookups are cancelled."
class GeocodeWithProvider(Step[GeocodeInput]):
    def __init__(self, geocoding: GeocodingService) -> None:
        self.geocoding = geocoding

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=10),
            heartbeat_timeout=timedelta(seconds=30),
            execute_retry=OPEN_REQUEST_RETRY,
            execute_lock_attributes=(LOCATION.lock(),),
        ).on_execute_failure_proceed_to(GeocodeProviderGaveUp)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: GeocodeInput
    ) -> StepDecision:
        task = asyncio.create_task(self.geocoding.geocode(input.provider, input.address))
        if not await _await_cancellable(context, task):
            return dead_end()  # request closed, so billing stops
        point = task.result()  # a provider error is raised and retried
        if LOCATION.get(context) is not None:
            return dead_end()  # another provider won the same instant
        location = Location(point.latitude, point.longitude, point.label, input.provider)
        LOCATION.set(context, location)
        STATUS.set(context, "requesting-crews")
        return go_to(
            SelectStations, LocatedIncident(input.incident_number, location)
        ).with_canceling_sibling_steps(GeocodeWithProvider)


# dex:group group-id:locate group-label:"Locate address"
# dex:explanation text:"Give up on a failing provider and fail the incident only when all providers have failed."
class GeocodeProviderGaveUp(Step[GeocodeInput]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(GEOCODE_FAILURES.lock(),))

    def execute(self, context: Context, input: GeocodeInput) -> StepDecision:
        failed = [*(GEOCODE_FAILURES.get(context) or []), input.provider]
        GEOCODE_FAILURES.set(context, failed)
        if len(failed) >= len(PROVIDERS) and LOCATION.get(context) is None:
            STATUS.set(context, "location-failed")
            return force_fail("no geocoding provider could locate the address")
        return dead_end()


# dex:group group-id:crews group-label:"Request crews"
# dex:explanation text:"Pick the five nearest stations and ask each for a crew."
class SelectStations(Step[LocatedIncident]):
    def __init__(self, directory: StationDirectory) -> None:
        self.directory = directory

    def execute(self, context: Context, input: LocatedIncident) -> StepDecision:
        point = input.location
        stations = self.directory.nearest_stations(point, STATION_COUNT)
        ids = [s.station_id for s in stations]
        if len(ids) < CREWS_NEEDED:
            STATUS.set(context, "too-few-stations")
            return force_fail("fewer than two ambulance stations available")
        REQUESTED_STATIONS.set(context, ids)
        return go_to_many(
            *CREW_ANSWERS.fork(
                context,
                [
                    (lambda r, sid=sid: StepMovement.of(
                        RequestCrew, CrewRequestInput(input.incident_number, input.location, sid, r)))
                    for sid in ids
                ],
                lambda r: StepMovement.of(AwaitCrews, AwaitCrewsInput(input.incident_number, ids, r)),
            )
        )


# dex:group group-id:crews group-label:"Request crews"
# dex:explanation text:"Ask one station for a crew and report its answer; withdraw the request if cancelled."
class RequestCrew(Step[CrewRequestInput]):
    def __init__(self, rostering: RosteringService) -> None:
        self.rostering = rostering

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=10),
            heartbeat_timeout=timedelta(seconds=30),
            execute_retry=OPEN_REQUEST_RETRY,
        ).on_execute_failure_proceed_to(StationGaveUp)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: CrewRequestInput
    ) -> StepDecision:
        task = asyncio.create_task(
            self.rostering.request_crew(input.station_id, input.incident_number, _point(input.location))
        )
        try:
            answered = await _await_cancellable(context, task)
        except asyncio.CancelledError:
            await asyncio.shield(self.rostering.withdraw_request(input.station_id, input.incident_number))
            raise
        if not answered:
            await self.rostering.withdraw_request(input.station_id, input.incident_number)
            return dead_end()
        answer = task.result()
        return CREW_ANSWERS.end_branch(
            context, input.round, CrewOffer(answer.station_id, answer.crew_id, answer.eta_minutes)
        )


# dex:group group-id:crews group-label:"Request crews"
# dex:explanation text:"Release a station request that kept failing and fail the incident if two crews can no longer answer."
class StationGaveUp(Step[CrewRequestInput]):
    def __init__(self, rostering: RosteringService) -> None:
        self.rostering = rostering

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATION_FAILURES.lock(),))

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: CrewRequestInput
    ) -> StepDecision:
        await self.rostering.withdraw_request(input.station_id, input.incident_number)
        failed = [*(STATION_FAILURES.get(context) or []), input.station_id]
        STATION_FAILURES.set(context, failed)
        if STATION_COUNT - len(failed) < CREWS_NEEDED:
            STATUS.set(context, "too-few-stations")
            return force_fail("fewer than two stations can answer")
        return dead_end()


# dex:group group-id:dispatch group-label:"Dispatch crews"
# dex:explanation text:"Take the first two crew answers, dispatch them, withdraw the other requests and cancel pending ones."
class AwaitCrews(Step[AwaitCrewsInput]):
    def wait_for(self, context: Context, input: AwaitCrewsInput) -> Wait:
        return Wait.until(CREW_ANSWERS.for_branches(input.round, CREWS_NEEDED))

    def execute(self, context: Context, input: AwaitCrewsInput) -> StepDecision:
        offers = CREW_ANSWERS.branch_results(context, input.round)
        first, second = offers[0], offers[1]
        others = [s for s in input.station_ids if s not in (first.station_id, second.station_id)]
        STATUS.set(context, "dispatching")
        return go_to_many(
            *DISPATCH_RESULTS.fork(
                context,
                [
                    lambda r: StepMovement.of(DispatchCrew, DispatchInput(input.incident_number, first, r)),
                    lambda r: StepMovement.of(DispatchCrew, DispatchInput(input.incident_number, second, r)),
                    lambda r: StepMovement.of(WithdrawOtherStations, WithdrawInput(input.incident_number, others, r)),
                ],
                lambda r: StepMovement.of(FinishDispatch, FinishInput(input.incident_number, r)),
            )
        ).with_canceling_sibling_steps(RequestCrew)


# dex:group group-id:dispatch group-label:"Dispatch crews"
# dex:explanation text:"Dispatch one crew with a stable reference so a retry after a timeout never dispatches it twice."
class DispatchCrew(Step[DispatchInput]):
    def __init__(self, dispatching: DispatchService) -> None:
        self.dispatching = dispatching

    def get_step_options(self) -> StepOptions:
        return (
            StepOptions(
                execute_lock_attributes=(DISPATCHED.lock(),),
                execute_method_timeout=timedelta(minutes=2),
                execute_retry=RetryPolicy(
                    initial_interval=timedelta(seconds=1), backoff_coefficient=2.0, maximum_attempts=6
                ),
            )
            .on_execute_failure_proceed_to(DispatchCrewFailed)
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: DispatchInput
    ) -> StepDecision:
        offer = input.offer
        reference = f"{input.incident_number}:{offer.crew_id}"  # same on every retry
        await self.dispatching.dispatch(reference, offer.crew_id, input.incident_number)
        DISPATCHED.set(
            context,
            [*(DISPATCHED.get(context) or []), DispatchedCrew(offer.station_id, offer.crew_id, offer.eta_minutes, reference)],
        )
        return DISPATCH_RESULTS.end_branch(context, input.round, f"dispatched:{offer.crew_id}")


# dex:group group-id:dispatch group-label:"Dispatch crews"
# dex:explanation text:"Report a crew whose dispatch kept failing so the incident ends as failed."
class DispatchCrewFailed(Step[DispatchInput]):
    def execute(self, context: Context, input: DispatchInput) -> StepDecision:
        return DISPATCH_RESULTS.end_branch(context, input.round, f"failed:{input.offer.crew_id}")


# dex:group group-id:dispatch group-label:"Dispatch crews"
# dex:explanation text:"Withdraw the requests to every station whose crew was not selected."
class WithdrawOtherStations(Step[WithdrawInput]):
    def __init__(self, rostering: RosteringService) -> None:
        self.rostering = rostering

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_retry=RetryPolicy(
                initial_interval=timedelta(seconds=1), backoff_coefficient=2.0, maximum_attempts=5
            ),
        ).on_execute_failure_proceed_to(WithdrawFailed)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: WithdrawInput
    ) -> StepDecision:
        for station_id in input.station_ids:
            await self.rostering.withdraw_request(station_id, input.incident_number)
        WITHDRAWN.set(context, input.station_ids)
        return DISPATCH_RESULTS.end_branch(context, input.round, "withdrawn")


# dex:group group-id:dispatch group-label:"Dispatch crews"
# dex:explanation text:"Report that the withdrawals could not be confirmed."
class WithdrawFailed(Step[WithdrawInput]):
    def execute(self, context: Context, input: WithdrawInput) -> StepDecision:
        return DISPATCH_RESULTS.end_branch(context, input.round, "withdraw-failed")


# dex:group group-id:dispatch group-label:"Dispatch crews"
# dex:explanation text:"Close the incident once both dispatches and the withdrawals have reported."
class FinishDispatch(Step[FinishInput]):
    def wait_for(self, context: Context, input: FinishInput) -> Wait:
        return Wait.until(DISPATCH_RESULTS.for_all_branches(input.round))

    def execute(self, context: Context, input: FinishInput) -> StepDecision:
        results = DISPATCH_RESULTS.branch_results(context, input.round)
        if any(r.startswith("failed:") for r in results):
            STATUS.set(context, "dispatch-failed")
            return force_fail("a crew could not be dispatched")
        STATUS.set(context, "dispatched")
        return graceful_complete(input.incident_number)


def _point(location: Location) -> Any:
    from .services import GeoPoint

    return GeoPoint(location.latitude, location.longitude, location.label)


# --------------------------------------------------------------------------- flow
class AmbulanceDispatchFlow(Flow[IncidentRequest]):
    def __init__(
        self,
        geocoding: GeocodingService,
        directory: StationDirectory,
        rostering: RosteringService,
        dispatching: DispatchService,
    ) -> None:
        self.start_geocoding = StartGeocoding()
        self.geocode = GeocodeWithProvider(geocoding)
        self.geocode_gave_up = GeocodeProviderGaveUp()
        self.select_stations = SelectStations(directory)
        self.request_crew = RequestCrew(rostering)
        self.station_gave_up = StationGaveUp(rostering)
        self.await_crews = AwaitCrews()
        self.dispatch_crew = DispatchCrew(dispatching)
        self.dispatch_failed = DispatchCrewFailed()
        self.withdraw = WithdrawOtherStations(rostering)
        self.withdraw_failed = WithdrawFailed()
        self.finish = FinishDispatch()

    def get_steps(self) -> StepList[IncidentRequest]:
        return StepList.start_step(self.start_geocoding).other_steps(
            self.geocode, self.geocode_gave_up, self.select_stations, self.request_crew,
            self.station_gave_up, self.await_crews, self.dispatch_crew, self.dispatch_failed,
            self.withdraw, self.withdraw_failed, self.finish,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            STATUS, LOCATION, DISPATCHED, REQUESTED_STATIONS, GEOCODE_FAILURES,
            STATION_FAILURES, WITHDRAWN, CREW_ANSWERS, DISPATCH_RESULTS,
        )

    # dex:field attribute-key:incident-status value-type:string editable:false description:"Incident status" ui-slot:status
    @rpc(name="GetDexSummary")
    def get_dex_summary(self, context: Context) -> RPCResult[dict[str, Any]]:
        return RPCResult({"incident-status": STATUS.get(context)})

    # dex:field attribute-key:incident-status value-type:string editable:false description:"Incident status" ui-slot:status
    # dex:field attribute-key:location value-type:json editable:false description:"Location used (with the provider that found it)"
    # dex:field attribute-key:dispatched-crews value-type:array editable:false description:"Crews dispatched"
    @rpc(name="GetDexDisplay")
    def get_dex_display(self, context: Context) -> RPCResult[dict[str, Any]]:
        return RPCResult({
            "incident-status": STATUS.get(context),
            "location": LOCATION.get(context),
            "dispatched-crews": DISPATCHED.get(context),
        })
