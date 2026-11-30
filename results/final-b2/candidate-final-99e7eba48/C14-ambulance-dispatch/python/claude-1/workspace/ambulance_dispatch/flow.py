"""Ambulance dispatch for one incident: locate, ask five stations, dispatch two crews."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable
from dataclasses import dataclass
from datetime import timedelta
from typing import TypeVar

from dex import (
    AsyncContext,
    Attribute,
    Channel,
    Context,
    Flow,
    PersistenceSchema,
    RetryPolicy,
    RPCResult,
    Step,
    StepDecision,
    StepList,
    StepMovement,
    StepOptions,
    Wait,
    dead_end,
    go_to,
    go_to_many,
    graceful_complete,
    rpc,
)

from .services import (
    GEOCODING_PROVIDERS,
    STATION_COUNT,
    CrewAnswer,
    Location,
    Services,
    Station,
)

T = TypeVar("T")

MANUAL_PROVIDER = "dispatcher (manual)"

# A provider or rostering answer takes seconds to a few minutes.
ANSWER_TIMEOUT = timedelta(minutes=10)
HEARTBEAT_TIMEOUT = timedelta(minutes=1)
HEARTBEAT_INTERVAL_SECONDS = 20.0
EXTERNAL_RETRY = RetryPolicy(
    maximum_attempts=3,
    total_duration=timedelta(minutes=35),  # ~3 attempts x 10 min + backoff
)
SHORT_CALL_TIMEOUT = timedelta(minutes=2)
SHORT_CALL_SECONDS = 20.0
SHORT_RETRY = RetryPolicy(maximum_attempts=5, total_duration=timedelta(minutes=15))


@dataclass(frozen=True)
class Incident:
    incident_number: str
    address: str


@dataclass(frozen=True)
class LocateRequest:
    provider: str
    address: str


@dataclass(frozen=True)
class CrewRequest:
    station: Station
    location: Location


@dataclass(frozen=True)
class CrewSelection:
    crews: list[CrewAnswer]


@dataclass(frozen=True)
class WithdrawRequest:
    station_ids: list[str]


@dataclass(frozen=True)
class DispatchResult:
    incident_number: str
    location: Location
    location_provider: str
    crews: list[CrewAnswer]


INCIDENT_NUMBER = Attribute("incident-number", str)
ADDRESS = Attribute("address", str)
STATUS = Attribute("status", str)
LOCATION = Attribute("location", Location)
LOCATION_PROVIDER = Attribute("location-provider", str)
FAILED_PROVIDERS = Attribute("failed-providers", list[str])
STATIONS = Attribute("stations", list[Station])
UNAVAILABLE_STATIONS = Attribute("unavailable-stations", list[str])
DISPATCHED_CREWS = Attribute("dispatched-crews", list[CrewAnswer])
WITHDRAWAL_UNCONFIRMED = Attribute("withdrawal-unconfirmed", bool)

CREW_ANSWERS = Channel("crew-answers", CrewAnswer)
MANUAL_LOCATION = Channel("manual-location", Location)
DISPATCH_RETRY = Channel("dispatch-retry", bool)


def crew_request_reference(incident_number: str, station_id: str) -> str:
    return f"{incident_number}:request:{station_id}"


def dispatch_reference(incident_number: str, crew_id: str) -> str:
    """Stable per incident and crew, so a repeated dispatch is dropped, never doubled."""
    return f"{incident_number}:dispatch:{crew_id}"


async def await_with_heartbeat(context: AsyncContext, call: Awaitable[T]) -> T:
    """Run one long external call. On cancellation the call is cancelled right away,
    which ends the open (billed) request."""
    task = asyncio.ensure_future(call)
    try:
        while True:
            done, _ = await asyncio.wait({task}, timeout=HEARTBEAT_INTERVAL_SECONDS)
            if done:
                return task.result()
            await context.heartbeat()
    except asyncio.CancelledError:
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        raise


def long_call_options() -> StepOptions:
    return StepOptions(
        execute_method_timeout=ANSWER_TIMEOUT,
        heartbeat_timeout=HEARTBEAT_TIMEOUT,
        execute_retry=EXTERNAL_RETRY,
    )


# dex:group group-id:locate group-label:"Locate the address"
# dex:explanation text:"Open the three geocoding lookups for the caller's address."
class LocateAddress(Step[Incident]):
    def execute(self, context: Context, input: Incident) -> StepDecision:
        INCIDENT_NUMBER.set(context, input.incident_number)
        ADDRESS.set(context, input.address)
        STATUS.set(context, "locating address")
        return go_to_many(
            *[
                StepMovement.of(LookupLocation, LocateRequest(provider, input.address))
                for provider in GEOCODING_PROVIDERS
            ]
        )


# dex:group group-id:locate group-label:"Locate the address"
# dex:explanation text:"Ask one geocoding provider; the first location returned wins and ends the other lookups."
class LookupLocation(Step[LocateRequest]):
    def __init__(self, services: Services) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return long_call_options().on_execute_failure_proceed_to(ProviderGivenUp)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: LocateRequest
    ) -> StepDecision:
        location = await await_with_heartbeat(
            context, self.services.geocoding.locate(input.provider, input.address)
        )
        if LOCATION.get(context) is not None:
            return dead_end()  # another provider answered first
        LOCATION.set(context, location)
        LOCATION_PROVIDER.set(context, input.provider)
        STATUS.set(context, "finding nearest stations")
        return go_to(FindNearestStations, location).with_canceling_sibling_steps(
            LookupLocation
        )


# dex:group group-id:locate group-label:"Locate the address"
# dex:explanation text:"Give up on a provider that keeps failing; ask for a manual location when all three are given up."
class ProviderGivenUp(Step[LocateRequest]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(FAILED_PROVIDERS.lock(),))

    def execute(self, context: Context, input: LocateRequest) -> StepDecision:
        failed = [*(FAILED_PROVIDERS.get(context) or []), input.provider]
        FAILED_PROVIDERS.set(context, failed)
        if len(set(failed)) < len(GEOCODING_PROVIDERS):
            return dead_end()
        STATUS.set(context, "awaiting manual location")
        return go_to(AwaitManualLocation, None)


# dex:group group-id:locate group-label:"Locate the address"
# dex:explanation text:"Wait for a dispatcher to enter the location when no provider could find it."
class AwaitManualLocation(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(MANUAL_LOCATION.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        location = MANUAL_LOCATION.results(context)[0]
        LOCATION.set(context, location)
        LOCATION_PROVIDER.set(context, MANUAL_PROVIDER)
        STATUS.set(context, "finding nearest stations")
        return go_to(FindNearestStations, location)


# dex:group group-id:crews group-label:"Ask the stations"
# dex:explanation text:"Find the five nearest stations and ask each one for a crew."
class FindNearestStations(Step[Location]):
    def __init__(self, services: Services) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=SHORT_CALL_TIMEOUT, execute_retry=SHORT_RETRY
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: Location
    ) -> StepDecision:
        stations = await asyncio.wait_for(
            self.services.stations.nearest_stations(input, STATION_COUNT),
            SHORT_CALL_SECONDS,
        )
        STATIONS.set(context, stations)
        STATUS.set(context, "waiting for two crews")
        return go_to_many(
            *[
                StepMovement.of(RequestCrew, CrewRequest(station, input))
                for station in stations
            ],
            StepMovement.of(AwaitTwoCrews, None),
        )


# dex:group group-id:crews group-label:"Ask the stations"
# dex:explanation text:"Ask one station's rostering system for a crew and publish its answer."
class RequestCrew(Step[CrewRequest]):
    def __init__(self, services: Services) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return long_call_options().on_execute_failure_proceed_to(StationGivenUp)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: CrewRequest
    ) -> StepDecision:
        station_id = input.station.station_id
        reference = crew_request_reference(INCIDENT_NUMBER.get(context) or "", station_id)
        try:
            answer = await await_with_heartbeat(
                context, self.services.rostering.request_crew(reference, station_id)
            )
        except asyncio.CancelledError:
            # Withdrawn at once so this station's crew stays free.
            await asyncio.shield(
                self.services.rostering.withdraw_request(reference, station_id)
            )
            raise
        CREW_ANSWERS.publish(context, answer)
        return dead_end()


# dex:group group-id:crews group-label:"Ask the stations"
# dex:explanation text:"Record a station whose rostering system kept failing; the other stations still count."
class StationGivenUp(Step[CrewRequest]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(UNAVAILABLE_STATIONS.lock(),))

    def execute(self, context: Context, input: CrewRequest) -> StepDecision:
        unavailable = [*(UNAVAILABLE_STATIONS.get(context) or []), input.station.station_id]
        UNAVAILABLE_STATIONS.set(context, unavailable)
        return dead_end()


# dex:group group-id:crews group-label:"Ask the stations"
# dex:explanation text:"Take the first two answers, then dispatch those crews and withdraw every other request."
class AwaitTwoCrews(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(CREW_ANSWERS.for_n(2))

    def execute(self, context: Context, input: None) -> StepDecision:
        chosen = CREW_ANSWERS.results(context)
        chosen_ids = {answer.station_id for answer in chosen}
        others = [
            station.station_id
            for station in (STATIONS.get(context) or [])
            if station.station_id not in chosen_ids
        ]
        STATUS.set(context, "dispatching crews")
        # Later answers stay unread in the Channel and are ignored.
        return go_to_many(
            StepMovement.of(DispatchCrews, CrewSelection(list(chosen))),
            StepMovement.of(WithdrawUnusedRequests, WithdrawRequest(others)),
        ).with_canceling_steps(RequestCrew)


# dex:group group-id:dispatch group-label:"Dispatch"
# dex:explanation text:"Dispatch the two chosen crews once each, using a stable reference per crew."
class DispatchCrews(Step[CrewSelection]):
    def __init__(self, services: Services) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=SHORT_CALL_TIMEOUT, execute_retry=SHORT_RETRY
        ).on_execute_failure_proceed_to(AwaitDispatchRetry)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: CrewSelection
    ) -> StepDecision:
        incident_number = INCIDENT_NUMBER.get(context) or ""
        # A timeout after dispatching makes Dex retry this Step. The repeat carries
        # the same reference, so the dispatch service drops it.
        for crew in input.crews:
            await asyncio.wait_for(
                self.services.dispatch.dispatch_crew(
                    dispatch_reference(incident_number, crew.crew_id), crew.crew_id
                ),
                SHORT_CALL_SECONDS,
            )
        DISPATCHED_CREWS.set(context, list(input.crews))
        STATUS.set(context, "crews dispatched")
        location = LOCATION.get(context)
        assert location is not None
        return graceful_complete(
            DispatchResult(
                incident_number,
                location,
                LOCATION_PROVIDER.get(context) or "",
                list(input.crews),
            )
        )


# dex:group group-id:dispatch group-label:"Dispatch"
# dex:explanation text:"Wait for a dispatcher to retry after dispatching failed."
class AwaitDispatchRetry(Step[CrewSelection]):
    def wait_for(self, context: Context, input: CrewSelection) -> Wait:
        STATUS.set(context, "dispatch failed, awaiting retry")
        return Wait.until(DISPATCH_RETRY.for_one())

    def execute(self, context: Context, input: CrewSelection) -> StepDecision:
        STATUS.set(context, "dispatching crews")
        return go_to(DispatchCrews, input)


# dex:group group-id:crews group-label:"Ask the stations"
# dex:explanation text:"Withdraw the requests to all stations not chosen so their crews stay free."
class WithdrawUnusedRequests(Step[WithdrawRequest]):
    def __init__(self, services: Services) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=SHORT_CALL_TIMEOUT, execute_retry=SHORT_RETRY
        ).on_execute_failure_proceed_to(WithdrawalNotConfirmed)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: WithdrawRequest
    ) -> StepDecision:
        incident_number = INCIDENT_NUMBER.get(context) or ""
        for station_id in input.station_ids:
            await asyncio.wait_for(
                self.services.rostering.withdraw_request(
                    crew_request_reference(incident_number, station_id), station_id
                ),
                SHORT_CALL_SECONDS,
            )
        return dead_end()


# dex:group group-id:crews group-label:"Ask the stations"
# dex:explanation text:"Record that a withdrawal could not be confirmed so a dispatcher can check."
class WithdrawalNotConfirmed(Step[WithdrawRequest]):
    def execute(self, context: Context, input: WithdrawRequest) -> StepDecision:
        WITHDRAWAL_UNCONFIRMED.set(context, True)
        return dead_end()


class AmbulanceDispatchFlow(Flow[Incident]):
    def __init__(self, services: Services) -> None:
        self.locate_address = LocateAddress()
        self.lookup_location = LookupLocation(services)
        self.provider_given_up = ProviderGivenUp()
        self.await_manual_location = AwaitManualLocation()
        self.find_nearest_stations = FindNearestStations(services)
        self.request_crew = RequestCrew(services)
        self.station_given_up = StationGivenUp()
        self.await_two_crews = AwaitTwoCrews()
        self.dispatch_crews = DispatchCrews(services)
        self.await_dispatch_retry = AwaitDispatchRetry()
        self.withdraw_unused_requests = WithdrawUnusedRequests(services)
        self.withdrawal_not_confirmed = WithdrawalNotConfirmed()

    def get_steps(self) -> StepList[Incident]:
        return StepList.start_step(self.locate_address).other_steps(
            self.lookup_location,
            self.provider_given_up,
            self.await_manual_location,
            self.find_nearest_stations,
            self.request_crew,
            self.station_given_up,
            self.await_two_crews,
            self.dispatch_crews,
            self.await_dispatch_retry,
            self.withdraw_unused_requests,
            self.withdrawal_not_confirmed,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            INCIDENT_NUMBER,
            ADDRESS,
            STATUS,
            LOCATION,
            LOCATION_PROVIDER,
            FAILED_PROVIDERS,
            STATIONS,
            UNAVAILABLE_STATIONS,
            DISPATCHED_CREWS,
            WITHDRAWAL_UNCONFIRMED,
            CREW_ANSWERS,
            MANUAL_LOCATION,
            DISPATCH_RETRY,
        )

    @rpc
    def provide_manual_location(self, context: Context, location: Location) -> RPCResult[bool]:
        """Dispatcher enters the location when every provider has been given up on."""
        if STATUS.get(context) != "awaiting manual location":
            return RPCResult(False)
        MANUAL_LOCATION.publish(context, location)
        return RPCResult(True)

    @rpc
    def retry_dispatch(self, context: Context) -> RPCResult[bool]:
        """Dispatcher retries the dispatch after it failed for good."""
        if STATUS.get(context) != "dispatch failed, awaiting retry":
            return RPCResult(False)
        DISPATCH_RETRY.publish(context, True)
        return RPCResult(True)
