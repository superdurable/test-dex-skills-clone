"""Durable ambulance dispatch. Services below are deliberately fixed-result stubs."""
import asyncio
import hashlib
from collections.abc import Awaitable
from typing import TypeVar
from dataclasses import dataclass
from datetime import timedelta

from dex import (AsyncContext, Attribute, Channel, Context, Flow, Join, JoinRound,
                 PersistenceSchema, RetryPolicy, Step, StepDecision, StepList,
                 StepMovement, StepOptions, Wait, dead_end, force_fail, go_to, go_to_many,
                 graceful_complete)


@dataclass(frozen=True)
class Incident:
    number: str
    address: str


@dataclass(frozen=True)
class Location:
    latitude: float
    longitude: float
    provider: str


@dataclass(frozen=True)
class Crew:
    station: str
    crew: str
    arrival_minutes: int


@dataclass(frozen=True)
class Lookup:
    incident: Incident
    provider: str
    round: JoinRound


@dataclass(frozen=True)
class LookupWait:
    incident: Incident
    round: JoinRound
    failures: int = 0


@dataclass(frozen=True)
class StationRequest:
    station: str
    round: JoinRound


@dataclass(frozen=True)
class DispatchInput:
    crews: list[Crew]
    index: int
    round: JoinRound


LOCATION = Attribute('location', Location)
DISPATCHED = Attribute('dispatched', list[Crew])
STATUS = Attribute('status', str)
GEO = Join('geocoding-results', Location)
GEO_FAILED = Channel('geocoding-failures', str)
CREWS = Join('crew-results', Crew)
DISPATCH_RESULTS = Join('dispatch-results', Crew)
DISPATCH_ONE = Attribute('dispatch-one', Crew)
DISPATCH_TWO = Attribute('dispatch-two', Crew)


T = TypeVar("T")


async def cancellable_request(context: AsyncContext, request: Awaitable[T], timeout: float) -> T:
    """Cancel the adapter promptly when Dex cancels this branch."""
    task = asyncio.ensure_future(asyncio.wait_for(request, timeout))
    try:
        while not task.done():
            if context.is_cancellation_requested():
                raise asyncio.CancelledError()
            await asyncio.wait({task}, timeout=0.1)
        return task.result()
    finally:
        if not task.done():
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass


async def geocode(provider: str, address: str) -> Location:
    # A real adapter must abort the remote request when this coroutine is cancelled.
    await asyncio.sleep(0)
    return Location(47.6062, -122.3321, provider)


def nearest_stations(location: Location) -> list[str]:
    # Fixed ranking stands in for a station directory and distance calculation.
    return ['station-1', 'station-2', 'station-3', 'station-4', 'station-5']


async def request_crew(station: str) -> Crew:
    # A real adapter must withdraw the request when this coroutine is cancelled.
    await asyncio.sleep(0)
    return Crew(station, f'{station}-crew', 5 + int(station[-1]))


async def dispatch_crew(crew: Crew, location: Location, reference: str) -> None:
    # Real service must deduplicate reference even after a timeout or restart.
    await asyncio.sleep(0)


def reference(flow_id: str, crew: Crew) -> str:
    return hashlib.sha256(f'{flow_id}\0{crew.station}\0{crew.crew}'.encode()).hexdigest()


def lookup_builder(incident: Incident, provider: str):
    return lambda round: StepMovement.of(Locate, Lookup(incident, provider, round))


def station_builder(station: str):
    return lambda round: StepMovement.of(RequestCrew, StationRequest(station, round))


# dex:group group-id:locate group-label:"Locate"
# dex:explanation text:"Start the three address lookups."
class StartIncident(Step[Incident]):
    def execute(self, context: Context, input: Incident) -> StepDecision:
        if not input.number.strip() or not input.address.strip():
            return force_fail('Incident number and address are required')
        STATUS.set(context, 'locating')
        return go_to_many(*GEO.fork(context,
            [lookup_builder(input, name) for name in ('provider-a', 'provider-b', 'provider-c')],
            lambda round: StepMovement.of(ChooseLocation, LookupWait(input, round))))


# dex:group group-id:locate group-label:"Locate"
# dex:explanation text:"Find the address with one provider, retrying failures."
class Locate(Step[Lookup]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(minutes=5),
            heartbeat_timeout=timedelta(minutes=5),
            execute_retry=RetryPolicy(maximum_attempts=3)).on_execute_failure_proceed_to(AbandonProvider)

    async def execute(self, context: AsyncContext, input: Lookup) -> StepDecision:
        location = await cancellable_request(context, geocode(input.provider, input.incident.address), 240)
        return GEO.end_branch(context, input.round, location)


# dex:group group-id:locate group-label:"Locate"
# dex:explanation text:"Count a provider that exhausted its retries."
class AbandonProvider(Step[Lookup]):
    def execute(self, context: Context, input: Lookup) -> StepDecision:
        GEO_FAILED.publish(context, input.provider)
        return dead_end()


# dex:group group-id:locate group-label:"Locate"
# dex:explanation text:"Accept the first location and cancel other lookups."
class ChooseLocation(Step[LookupWait]):
    def wait_for(self, context: Context, input: LookupWait) -> Wait:
        return Wait.any_of(GEO.for_first_branch(input.round), GEO_FAILED.at_least(1))

    def execute(self, context: Context, input: LookupWait) -> StepDecision:
        found = GEO.branch_results(context, input.round)
        if found:
            LOCATION.set(context, found[0])
            STATUS.set(context, 'requesting crews')
            return go_to(AskStations, found[0]).with_canceling_steps(Locate, AbandonProvider)
        failures = input.failures + len(GEO_FAILED.results(context))
        if failures >= 3:
            STATUS.set(context, 'location failed')
            return force_fail('All geocoding providers failed')
        return go_to(ChooseLocation, LookupWait(input.incident, input.round, failures))


# dex:group group-id:crews group-label:"Crews"
# dex:explanation text:"Ask the five nearest stations concurrently."
class AskStations(Step[Location]):
    def execute(self, context: Context, input: Location) -> StepDecision:
        return go_to_many(*CREWS.fork(context,
            [station_builder(station) for station in nearest_stations(input)],
            lambda round: StepMovement.of(ChooseCrews, round)))


# dex:group group-id:crews group-label:"Crews"
# dex:explanation text:"Wait for one station to supply a crew."
class RequestCrew(Step[StationRequest]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(minutes=10),
            heartbeat_timeout=timedelta(minutes=10), execute_retry=RetryPolicy(maximum_attempts=3))

    async def execute(self, context: AsyncContext, input: StationRequest) -> StepDecision:
        crew = await cancellable_request(context, request_crew(input.station), 540)
        return CREWS.end_branch(context, input.round, crew)


# dex:group group-id:crews group-label:"Crews"
# dex:explanation text:"Select two crews and withdraw the remaining requests."
class ChooseCrews(Step[JoinRound]):
    def wait_for(self, context: Context, input: JoinRound) -> Wait:
        return Wait.until(CREWS.for_branches(input, 2))

    def execute(self, context: Context, input: JoinRound) -> StepDecision:
        crews = list(CREWS.branch_results(context, input))
        STATUS.set(context, 'dispatching')
        return go_to_many(*DISPATCH_RESULTS.fork(context,
            [lambda round: StepMovement.of(DispatchCrew, DispatchInput(crews, 0, round)),
             lambda round: StepMovement.of(DispatchCrew, DispatchInput(crews, 1, round))],
            lambda round: StepMovement.of(FinishDispatch, round))).with_canceling_sibling_steps(RequestCrew)


# dex:group group-id:dispatch group-label:"Dispatch"
# dex:explanation text:"Dispatch each selected crew with a stable deduplication reference."
class DispatchCrew(Step[DispatchInput]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(seconds=30),
                           execute_retry=RetryPolicy(maximum_attempts=5))

    async def execute(self, context: AsyncContext, input: DispatchInput) -> StepDecision:
        crew = input.crews[input.index]
        location = LOCATION.get(context)
        if location is None:
            return force_fail('Location missing')
        await asyncio.wait_for(dispatch_crew(crew, location, reference(context.flow_id, crew)), 20)
        if input.index == 0:
            DISPATCH_ONE.set(context, crew)
        else:
            DISPATCH_TWO.set(context, crew)
        return DISPATCH_RESULTS.end_branch(context, input.round, crew)


# dex:group group-id:dispatch group-label:"Dispatch"
# dex:explanation text:"Record both successful dispatches."
class FinishDispatch(Step[JoinRound]):
    def wait_for(self, context: Context, input: JoinRound) -> Wait:
        return Wait.until(DISPATCH_RESULTS.for_all_branches(input))

    def execute(self, context: Context, input: JoinRound) -> StepDecision:
        DISPATCHED.set(context, list(DISPATCH_RESULTS.branch_results(context, input)))
        STATUS.set(context, 'dispatched')
        return graceful_complete('dispatched')


class AmbulanceIncident(Flow[Incident]):
    def get_steps(self) -> StepList[Incident]:
        return StepList.start_step(StartIncident()).other_steps(Locate(), AbandonProvider(),
            ChooseLocation(), AskStations(), RequestCrew(), ChooseCrews(), DispatchCrew(), FinishDispatch())

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(LOCATION, DISPATCHED, STATUS, GEO, GEO_FAILED, CREWS, DISPATCH_RESULTS, DISPATCH_ONE, DISPATCH_TWO)
