"""Durable incident workflow and HTTP calls to the dispatch center's services."""

import asyncio
import hashlib
import json
import logging
from dataclasses import dataclass
from datetime import timedelta
from urllib.parse import quote

import httpx
from dex import (
    AsyncContext,
    Attribute,
    AttributeMap,
    Channel,
    Context,
    Flow,
    PersistenceSchema,
    RetryPolicy,
    Step,
    StepDecision,
    StepList,
    StepMovement,
    StepOptions,
    Wait,
    dead_end,
    force_fail,
    go_to,
    go_to_many,
    graceful_complete,
)

LOG = logging.getLogger(__name__)
PROVIDERS = ("atlas-geo", "beacon-maps", "compass-locate")
STATION_COUNT = 5
CREW_COUNT = 2
# Allow a short margin beyond each service's advertised response time.
GEOCODE_TIMEOUT = 185
DIRECTORY_TIMEOUT = 5
ROSTER_TIMEOUT = 305
DISPATCH_TIMEOUT = 10


def stable_id(*parts: str) -> str:
    encoded = json.dumps(parts, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


@dataclass(frozen=True)
class Incident:
    incident_number: str
    address: str


@dataclass(frozen=True)
class Location:
    provider: str
    latitude: float
    longitude: float
    formatted_address: str

    def coordinates(self) -> dict[str, float]:
        return {"latitude": self.latitude, "longitude": self.longitude}


@dataclass(frozen=True)
class CrewOffer:
    station_id: str
    crew_id: str
    arrival_estimate_minutes: float


@dataclass(frozen=True)
class DispatchOrder:
    slot: str
    crew: CrewOffer
    reference: str


@dataclass(frozen=True)
class DispatchReceipt:
    dispatch_number: str
    crew_id: str
    reference: str


@dataclass(frozen=True)
class DispatchOutcome:
    receipt: DispatchReceipt | None


class Services:
    def __init__(self, base_url: str) -> None:
        self.base_url = base_url.rstrip("/")

    async def request(
        self,
        method: str,
        path: str,
        seconds: int,
        *,
        body: dict[str, str | float] | None = None,
        params: dict[str, float] | None = None,
    ) -> dict:
        # Each attempt owns its connection. Dex cancels the coroutine for a
        # losing Step, which unwinds the HTTP request and the client's transport.
        try:
            async with asyncio.timeout(seconds):
                async with httpx.AsyncClient(timeout=None, trust_env=False) as client:
                    response = await client.request(
                        method, self.base_url + path, json=body, params=params
                    )
                    response.raise_for_status()
                    return response.json()
        except asyncio.CancelledError:
            LOG.info("Closed canceled service request %s %s", method, path)
            raise


INCIDENT = Attribute("incident", Incident)
STATUS = Attribute("status", str)
LOCATION = Attribute("location", Location)
ORDERS = Attribute("dispatch-orders", list[DispatchOrder])
OUTCOMES = AttributeMap("dispatch-outcomes", DispatchOutcome)
LOCATIONS = Channel("located-addresses", Location)
LOOKUP_FAILURES = Channel("lookup-failures", str)
OFFERS = Channel("crew-offers", CrewOffer)
ROSTER_FAILURES = Channel("roster-failures", str)
DISPATCH_RESULTS = Channel("dispatch-results", bool)


def attempt_options(http_budget: int, attempts: int) -> StepOptions:
    attempt_limit = timedelta(seconds=http_budget + 10)
    return StepOptions(
        execute_method_timeout=attempt_limit,
        heartbeat_timeout=attempt_limit,
        execute_retry=RetryPolicy(
            maximum_attempts=attempts,
            maximum_interval=timedelta(seconds=8),
        ),
    )


# dex:group group-id:location group-label:"Locate the address"
# dex:explanation text:"Start lookups with all three geocoding providers."
class StartLookups(Step[Incident]):
    def execute(self, context: Context, input: Incident) -> StepDecision:
        INCIDENT.set(context, input)
        STATUS.set(context, "locating")
        return go_to_many(
            StepMovement.of(LocateAddress, PROVIDERS[0]),
            StepMovement.of(LocateAddress, PROVIDERS[1]),
            StepMovement.of(LocateAddress, PROVIDERS[2]),
            StepMovement.of(SelectLocation, None),
        )


# dex:group group-id:location group-label:"Locate the address"
# dex:explanation text:"Ask a provider to locate the address and report its result."
class LocateAddress(Step[str]):
    def __init__(self, services: Services) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return attempt_options(GEOCODE_TIMEOUT, 3).on_execute_failure_proceed_to(
            RecordLookupFailure
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: str
    ) -> StepDecision:
        incident = INCIDENT.get(context)
        result = await self.services.request(
            "POST", f"/geocoding/{input}/locate", GEOCODE_TIMEOUT,
            body={"incident_number": incident.incident_number, "address": incident.address},
        )
        location = Location(**result)
        if (
            location.provider != input
            or not -90 <= location.latitude <= 90
            or not -180 <= location.longitude <= 180
        ):
            raise ValueError("Geocoder returned an invalid location")
        LOCATIONS.publish(context, location)
        return dead_end()


# dex:group group-id:location group-label:"Locate the address"
# dex:explanation text:"Report that one geocoder exhausted its attempts."
class RecordLookupFailure(Step[str]):
    def execute(self, context: Context, input: str) -> StepDecision:
        LOOKUP_FAILURES.publish(context, input)
        return dead_end()


# dex:group group-id:location group-label:"Locate the address"
# dex:explanation text:"Save the first successful location and cancel the other lookups."
class SelectLocation(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.any_of(LOCATIONS.for_one(), LOOKUP_FAILURES.for_n(len(PROVIDERS)))

    def execute(self, context: Context, input: None) -> StepDecision:
        locations = LOCATIONS.results(context)
        if not locations:
            STATUS.set(context, "geocoding_failed")
            return force_fail("All geocoding providers exhausted their attempts")
        LOCATION.set(context, locations[0])
        STATUS.set(context, "finding_stations")
        return go_to(FindStations, None).with_canceling_steps(
            LocateAddress, RecordLookupFailure
        )


# dex:group group-id:crew-selection group-label:"Select two crews"
# dex:explanation text:"Find the five nearest stations and start all five crew requests."
class FindStations(Step[None]):
    def __init__(self, services: Services) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return attempt_options(DIRECTORY_TIMEOUT, 3).on_execute_failure_proceed_to(
            RecordDirectoryFailure
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: None
    ) -> StepDecision:
        location = LOCATION.get(context)
        result = await self.services.request(
            "GET", "/stations/nearest", DIRECTORY_TIMEOUT, params=location.coordinates()
        )
        station_ids = [station["station_id"] for station in result["stations"]]
        if len(station_ids) != STATION_COUNT or len(set(station_ids)) != STATION_COUNT:
            raise ValueError("The directory did not return five distinct stations")
        STATUS.set(context, "requesting_crews")
        requests = [StepMovement.of(RequestCrew, station_id) for station_id in station_ids]
        return go_to_many(*requests, StepMovement.of(SelectCrews, None))


# dex:group group-id:crew-selection group-label:"Select two crews"
# dex:explanation text:"Record that the station directory exhausted its attempts."
class RecordDirectoryFailure(Step[None]):
    def execute(self, context: Context, input: None) -> StepDecision:
        STATUS.set(context, "directory_failed")
        return force_fail("The station directory exhausted its attempts")


# dex:group group-id:crew-selection group-label:"Select two crews"
# dex:explanation text:"Request a crew and its arrival estimate from one station."
class RequestCrew(Step[str]):
    def __init__(self, services: Services) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return attempt_options(ROSTER_TIMEOUT, 2).on_execute_failure_proceed_to(
            RecordRosterFailure
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: str
    ) -> StepDecision:
        incident = INCIDENT.get(context)
        location = LOCATION.get(context)
        station_id = quote(input, safe="")
        result = await self.services.request(
            "POST", f"/rostering/stations/{station_id}/crew-requests", ROSTER_TIMEOUT,
            body={"incident_number": incident.incident_number, **location.coordinates()},
        )
        offer = CrewOffer(**result)
        if (
            offer.station_id != input
            or not offer.crew_id
            or not offer.arrival_estimate_minutes >= 0
        ):
            raise ValueError("Rostering returned an invalid offer")
        OFFERS.publish(context, offer)
        return dead_end()


# dex:group group-id:crew-selection group-label:"Select two crews"
# dex:explanation text:"Report that one station could not be reached after retries."
class RecordRosterFailure(Step[str]):
    def execute(self, context: Context, input: str) -> StepDecision:
        ROSTER_FAILURES.publish(context, input)
        return dead_end()


# dex:group group-id:crew-selection group-label:"Select two crews"
# dex:explanation text:"Save the first two offers, withdraw outstanding requests, and send both crews."
class SelectCrews(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.any_of(
            OFFERS.for_n(CREW_COUNT),
            ROSTER_FAILURES.for_n(STATION_COUNT - CREW_COUNT + 1),
        )

    def execute(self, context: Context, input: None) -> StepDecision:
        offers = OFFERS.results(context)
        if not offers:
            STATUS.set(context, "rostering_failed")
            return force_fail("Too few stations returned a crew")
        incident = INCIDENT.get(context)
        orders = [
            DispatchOrder(
                str(index), crew, "ambulance-" + stable_id(incident.incident_number, crew.crew_id)
            )
            for index, crew in enumerate(offers, start=1)
        ]
        ORDERS.set(context, orders)
        STATUS.set(context, "dispatching")
        return go_to_many(
            StepMovement.of(DispatchCrew, orders[0]),
            StepMovement.of(DispatchCrew, orders[1]),
            StepMovement.of(FinishDispatch, None),
        ).with_canceling_steps(RequestCrew, RecordRosterFailure)


# dex:group group-id:dispatch group-label:"Dispatch crews"
# dex:explanation text:"Dispatch one selected crew using the same reference for every attempt."
class DispatchCrew(Step[DispatchOrder]):
    def __init__(self, services: Services) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return attempt_options(DISPATCH_TIMEOUT, 8).on_execute_failure_proceed_to(
            RecordUnconfirmedDispatch
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: DispatchOrder
    ) -> StepDecision:
        incident = INCIDENT.get(context)
        location = LOCATION.get(context)
        result = await self.services.request(
            "POST", "/dispatch/crews", DISPATCH_TIMEOUT,
            body={
                "reference": input.reference,
                "incident_number": incident.incident_number,
                "station_id": input.crew.station_id,
                "crew_id": input.crew.crew_id,
                **location.coordinates(),
            },
        )
        receipt = DispatchReceipt(**result)
        if (
            receipt.reference != input.reference
            or receipt.crew_id != input.crew.crew_id
            or not receipt.dispatch_number
        ):
            raise ValueError("Dispatch returned an invalid confirmation")
        OUTCOMES.set(context, input.slot, DispatchOutcome(receipt))
        DISPATCH_RESULTS.publish(context, True)
        return dead_end()


# dex:group group-id:dispatch group-label:"Dispatch crews"
# dex:explanation text:"Report a dispatch whose confirmation remained unavailable after retries."
class RecordUnconfirmedDispatch(Step[DispatchOrder]):
    def execute(self, context: Context, input: DispatchOrder) -> StepDecision:
        OUTCOMES.set(context, input.slot, DispatchOutcome(None))
        DISPATCH_RESULTS.publish(context, False)
        return dead_end()


# dex:group group-id:dispatch group-label:"Dispatch crews"
# dex:explanation text:"Close the incident after both dispatch branches report their outcomes."
class FinishDispatch(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(DISPATCH_RESULTS.for_n(CREW_COUNT))

    def execute(self, context: Context, input: None) -> StepDecision:
        if not all(DISPATCH_RESULTS.results(context)):
            STATUS.set(context, "dispatch_unconfirmed")
            return force_fail("At least one dispatch could not be confirmed")
        STATUS.set(context, "dispatched")
        return graceful_complete()


class IncidentDispatch(Flow[Incident]):
    def __init__(self, services: Services) -> None:
        self.start_lookups = StartLookups()
        self.locate_address = LocateAddress(services)
        self.record_lookup_failure = RecordLookupFailure()
        self.select_location = SelectLocation()
        self.find_stations = FindStations(services)
        self.record_directory_failure = RecordDirectoryFailure()
        self.request_crew = RequestCrew(services)
        self.record_roster_failure = RecordRosterFailure()
        self.select_crews = SelectCrews()
        self.dispatch_crew = DispatchCrew(services)
        self.record_unconfirmed_dispatch = RecordUnconfirmedDispatch()
        self.finish_dispatch = FinishDispatch()

    def get_steps(self) -> StepList[Incident]:
        return StepList.start_step(self.start_lookups).other_steps(
            self.locate_address, self.record_lookup_failure, self.select_location,
            self.find_stations, self.record_directory_failure, self.request_crew,
            self.record_roster_failure, self.select_crews, self.dispatch_crew,
            self.record_unconfirmed_dispatch, self.finish_dispatch,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            INCIDENT, STATUS, LOCATION, ORDERS, OUTCOMES, LOCATIONS, LOOKUP_FAILURES,
            OFFERS, ROSTER_FAILURES, DISPATCH_RESULTS,
        )
