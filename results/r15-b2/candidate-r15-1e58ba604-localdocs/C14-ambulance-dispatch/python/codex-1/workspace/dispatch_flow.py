"""Dex workflow for locating an incident and dispatching two ambulance crews."""

import asyncio
import hashlib
import json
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

PROVIDERS = ("atlas-geo", "beacon-maps", "compass-locate")
STATION_COUNT = 5
CREW_COUNT = 2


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


@dataclass(frozen=True)
class CrewOffer:
    station_id: str
    crew_id: str
    arrival_estimate_minutes: int


@dataclass(frozen=True)
class DispatchReceipt:
    dispatch_number: str
    crew_id: str
    reference: str


@dataclass(frozen=True)
class DispatchResult:
    incident_number: str
    location: Location
    crews: list[CrewOffer]


@dataclass(frozen=True)
class CrewDispatch:
    slot: str
    offer: CrewOffer
    reference: str

    @classmethod
    def for_incident(cls, slot: str, offer: CrewOffer, incident: Incident) -> "CrewDispatch":
        reference = "ambulance-" + stable_key(incident.incident_number, offer.crew_id)
        return cls(slot, offer, reference)


INCIDENT = Attribute("incident", Incident)
LOCATION = Attribute("location", Location)
SELECTED_CREWS = Attribute("selected-crews", list[CrewOffer])
DISPATCH_RECEIPTS = AttributeMap("dispatch-receipts", DispatchReceipt)
LOCATIONS = Channel("geocode-results", Location)
GEOCODE_FAILURES = Channel("geocode-failures", str)
CREW_OFFERS = Channel("crew-offers", CrewOffer)
STATION_FAILURES = Channel("station-failures", str)
DISPATCH_OUTCOMES = Channel("dispatch-outcomes", bool)


def stable_key(*parts: str) -> str:
    return hashlib.sha256(json.dumps(parts, ensure_ascii=True).encode()).hexdigest()


class DispatchServices:
    def __init__(self, base_url: str) -> None:
        self.base_url = base_url

    async def request(
        self, method: str, path: str, timeout: int, *,
        payload: dict | None = None, params: dict | None = None,
    ) -> dict:
        # A request owns its connection. Dex cancellation unwinds the async
        # request and closes the socket, ending billing or withdrawing it.
        async with httpx.AsyncClient(base_url=self.base_url, trust_env=False) as client:
            async with asyncio.timeout(timeout):
                response = await client.request(
                    method, path, json=payload, params=params, timeout=timeout
                )
                response.raise_for_status()
                return response.json()


def service_attempts(
    seconds: int, attempts: int, retry_minutes: int,
) -> StepOptions:
    attempt_timeout = timedelta(seconds=seconds + 10)
    return StepOptions(
        execute_method_timeout=attempt_timeout,
        heartbeat_timeout=attempt_timeout,
        execute_retry=RetryPolicy(
            maximum_attempts=attempts,
            maximum_interval=timedelta(seconds=20),
            total_duration=timedelta(minutes=retry_minutes),
        ),
    )


def coordinates(location: Location) -> dict[str, float]:
    return {"latitude": location.latitude, "longitude": location.longitude}


# dex:group group-id:locate group-label:"Locate the incident"
# dex:explanation text:"Ask all three geocoders to locate the incident in parallel."
class StartGeocoding(Step[Incident]):
    def execute(self, context: Context, input: Incident) -> StepDecision:
        return go_to_many(
            StepMovement.of(SelectLocation, None),
            *(StepMovement.of(LocateAddress, provider) for provider in PROVIDERS),
        )


# dex:group group-id:locate group-label:"Locate the incident"
# dex:explanation text:"Request the incident location from one geocoding provider."
class LocateAddress(Step[str]):
    def __init__(self, services: DispatchServices) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return service_attempts(185, 3, 11).on_execute_failure_proceed_to(GeocoderFailed)

    async def execute(self, context: AsyncContext, input: str) -> StepDecision:
        incident = INCIDENT.get(context)
        data = await self.services.request(
            "POST", f"/geocoding/{input}/locate", 185,
            payload={"address": incident.address, "incident_number": incident.incident_number},
        )
        location = Location(input, data["latitude"], data["longitude"], data["formatted_address"])
        LOCATIONS.publish(context, location)
        return dead_end()


# dex:group group-id:locate group-label:"Locate the incident"
# dex:explanation text:"Record that one provider exhausted its lookup attempts."
class GeocoderFailed(Step[str]):
    def execute(self, context: Context, input: str) -> StepDecision:
        GEOCODE_FAILURES.publish(context, input)
        return dead_end()


# dex:group group-id:locate group-label:"Locate the incident"
# dex:explanation text:"Commit the first successful location and close the other lookups."
class SelectLocation(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.any_of(LOCATIONS.for_one(), GEOCODE_FAILURES.for_n(len(PROVIDERS)))

    def execute(self, context: Context, input: None) -> StepDecision:
        locations = LOCATIONS.results(context)
        if not locations:
            return force_fail("All three geocoders exhausted their lookup attempts.")
        LOCATION.set(context, locations[0])
        return go_to(FindNearestStations, None).with_canceling_sibling_steps(LocateAddress)


# dex:group group-id:roster group-label:"Find two crews"
# dex:explanation text:"Find the five closest stations and request their crews in parallel."
class FindNearestStations(Step[None]):
    def __init__(self, services: DispatchServices) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return service_attempts(10, 3, 2)

    async def execute(self, context: AsyncContext, input: None) -> StepDecision:
        data = await self.services.request(
            "GET", "/stations/nearest", 10, params=coordinates(LOCATION.get(context))
        )
        station_ids = [station["station_id"] for station in data["stations"]]
        if len(station_ids) != STATION_COUNT or len(set(station_ids)) != STATION_COUNT:
            raise ValueError("The station directory must return five distinct stations.")
        return go_to_many(
            StepMovement.of(SelectCrews, None),
            *(StepMovement.of(RequestCrew, station_id) for station_id in station_ids),
        )


# dex:group group-id:roster group-label:"Find two crews"
# dex:explanation text:"Ask one station for its crew and arrival estimate."
class RequestCrew(Step[str]):
    def __init__(self, services: DispatchServices) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return service_attempts(305, 3, 17).on_execute_failure_proceed_to(StationRequestFailed)

    async def execute(self, context: AsyncContext, input: str) -> StepDecision:
        incident = INCIDENT.get(context)
        data = await self.services.request(
            "POST", f"/rostering/stations/{quote(input, safe='')}/crew-requests", 305,
            payload={"incident_number": incident.incident_number, **coordinates(LOCATION.get(context))},
        )
        if data["station_id"] != input:
            raise ValueError("The offer belongs to a different station.")
        CREW_OFFERS.publish(context, CrewOffer(**data))
        return dead_end()


# dex:group group-id:roster group-label:"Find two crews"
# dex:explanation text:"Record a station request that exhausted its transport retries."
class StationRequestFailed(Step[str]):
    def execute(self, context: Context, input: str) -> StepDecision:
        STATION_FAILURES.publish(context, input)
        return dead_end()


# dex:group group-id:roster group-label:"Find two crews"
# dex:explanation text:"Commit the first two offers, withdraw the other requests, and start both dispatches."
class SelectCrews(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.any_of(
            CREW_OFFERS.for_n(CREW_COUNT),
            STATION_FAILURES.for_n(STATION_COUNT - CREW_COUNT + 1),
        )

    def execute(self, context: Context, input: None) -> StepDecision:
        offers = list(CREW_OFFERS.results(context))
        if not offers:
            return force_fail("Too few stations returned crew offers.")
        SELECTED_CREWS.set(context, offers)
        incident = INCIDENT.get(context)
        return go_to_many(
            StepMovement.of(DispatchCrew, CrewDispatch.for_incident("first", offers[0], incident)),
            StepMovement.of(DispatchCrew, CrewDispatch.for_incident("second", offers[1], incident)),
            StepMovement.of(ConfirmDispatches, None),
        ).with_canceling_sibling_steps(RequestCrew)


# dex:group group-id:dispatch group-label:"Dispatch the crews"
# dex:explanation text:"Dispatch one selected crew and record its confirmation."
class DispatchCrew(Step[CrewDispatch]):
    def __init__(self, services: DispatchServices) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return service_attempts(10, 8, 5).on_execute_failure_proceed_to(DispatchUnconfirmed)

    async def execute(self, context: AsyncContext, input: CrewDispatch) -> StepDecision:
        incident = INCIDENT.get(context)
        offer = input.offer
        data = await self.services.request(
            "POST", "/dispatch/crews", 10,
            payload={
                "reference": input.reference,
                "incident_number": incident.incident_number,
                "station_id": offer.station_id,
                "crew_id": offer.crew_id,
                **coordinates(LOCATION.get(context)),
            },
        )
        receipt = DispatchReceipt(**data)
        if receipt.reference != input.reference or receipt.crew_id != offer.crew_id:
            raise ValueError("The dispatch confirmation does not match the request.")
        DISPATCH_RECEIPTS.set(context, input.slot, receipt)
        DISPATCH_OUTCOMES.publish(context, True)
        return dead_end()


# dex:group group-id:dispatch group-label:"Dispatch the crews"
# dex:explanation text:"Mark a dispatch whose outcome remained unconfirmed after retries."
class DispatchUnconfirmed(Step[CrewDispatch]):
    def execute(self, context: Context, input: CrewDispatch) -> StepDecision:
        DISPATCH_OUTCOMES.publish(context, False)
        return dead_end()


# dex:group group-id:dispatch group-label:"Dispatch the crews"
# dex:explanation text:"Close the incident after both dispatch outcomes are known."
class ConfirmDispatches(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(DISPATCH_OUTCOMES.for_n(CREW_COUNT))

    def execute(self, context: Context, input: None) -> StepDecision:
        if not all(DISPATCH_OUTCOMES.results(context)):
            return force_fail("At least one dispatch remains unconfirmed after retries.")
        return graceful_complete(DispatchResult(
            INCIDENT.get(context).incident_number,
            LOCATION.get(context),
            SELECTED_CREWS.get(context),
        ))


class AmbulanceDispatchFlow(Flow[Incident]):
    def __init__(self, services: DispatchServices) -> None:
        self.start_geocoding = StartGeocoding()
        self.locate_address = LocateAddress(services)
        self.geocoder_failed = GeocoderFailed()
        self.select_location = SelectLocation()
        self.find_nearest_stations = FindNearestStations(services)
        self.request_crew = RequestCrew(services)
        self.station_request_failed = StationRequestFailed()
        self.select_crews = SelectCrews()
        self.dispatch_crew = DispatchCrew(services)
        self.dispatch_unconfirmed = DispatchUnconfirmed()
        self.confirm_dispatches = ConfirmDispatches()

    def get_steps(self) -> StepList[Incident]:
        return StepList.start_step(self.start_geocoding).other_steps(
            self.locate_address,
            self.geocoder_failed,
            self.select_location,
            self.find_nearest_stations,
            self.request_crew,
            self.station_request_failed,
            self.select_crews,
            self.dispatch_crew,
            self.dispatch_unconfirmed,
            self.confirm_dispatches,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            INCIDENT, LOCATION, SELECTED_CREWS, DISPATCH_RECEIPTS, LOCATIONS,
            GEOCODE_FAILURES, CREW_OFFERS, STATION_FAILURES, DISPATCH_OUTCOMES,
        )
