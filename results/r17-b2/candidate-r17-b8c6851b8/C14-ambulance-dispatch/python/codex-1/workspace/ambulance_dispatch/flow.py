from dataclasses import dataclass
from datetime import timedelta
from hashlib import sha256
import json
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
class Lookup:
    incident: Incident
    provider: str


@dataclass(frozen=True)
class StationRequest:
    station_id: str


@dataclass(frozen=True)
class CrewOffer:
    station_id: str
    crew_id: str
    arrival_estimate_minutes: int


@dataclass(frozen=True)
class DispatchOrder:
    slot: str
    offer: CrewOffer


@dataclass(frozen=True)
class DispatchReceipt:
    dispatch_number: str
    reference: str
    crew: CrewOffer


INCIDENT = Attribute("incident", Incident)
LOCATION = Attribute("location", Location)
SELECTED_CREWS = Attribute("selected-crews", list[CrewOffer])
DISPATCHED = AttributeMap("dispatched", DispatchReceipt)
PHASE = Attribute("phase", str)
ISSUE = Attribute("issue", str)

LOCATED = Channel("located", Location)
LOOKUP_EXHAUSTED = Channel("lookup-exhausted", str)
OFFERED = Channel("offered", CrewOffer)
STATION_EXHAUSTED = Channel("station-exhausted", str)
DISPATCH_FINISHED = Channel("dispatch-finished", bool)

PROVIDERS = ("atlas-geo", "beacon-maps", "compass-locate")
DISPATCH_SLOTS = ("1", "2")


def dispatch_reference(incident_number: str, crew_id: str) -> str:
    identity = json.dumps([incident_number, crew_id], ensure_ascii=True)
    return "ambulance-" + sha256(identity.encode()).hexdigest()


def call_options(seconds: int, attempts: int) -> StepOptions:
    limit = timedelta(seconds=seconds)
    return StepOptions(
        execute_method_timeout=limit,
        heartbeat_timeout=limit,
        execute_retry=RetryPolicy(
            maximum_attempts=attempts,
            initial_interval=timedelta(seconds=1),
            backoff_coefficient=2,
            maximum_interval=timedelta(seconds=15),
        ),
    )


# dex:group group-id:location group-label:"Locate incident"
# dex:explanation text:"Start all three geocoding providers for the incident address."
class StartLocationRace(Step[Incident]):
    def execute(self, context: Context, input: Incident) -> StepDecision:
        PHASE.set(context, "locating")
        return go_to_many(
            StepMovement.of(SelectLocation, None),
            *(StepMovement.of(LocateAddress, Lookup(input, provider)) for provider in PROVIDERS),
        )


# dex:group group-id:location group-label:"Locate incident"
# dex:explanation text:"Look up the address with one provider using a cancellable HTTP call."
class LocateAddress(Step[Lookup]):
    def __init__(self, http: httpx.AsyncClient | None):
        self.http = http

    def get_step_options(self) -> StepOptions:
        return call_options(195, 3).on_execute_failure_proceed_to(RecordLookupExhausted)

    async def execute(self, context: AsyncContext, input: Lookup) -> StepDecision:
        assert self.http is not None
        response = await self.http.post(
            f"/geocoding/{input.provider}/locate",
            json={
                "incident_number": input.incident.incident_number,
                "address": input.incident.address,
            },
            timeout=185,
        )
        response.raise_for_status()
        LOCATED.publish(context, Location(**response.json()))
        return dead_end()


# dex:group group-id:location group-label:"Locate incident"
# dex:explanation text:"Report that a geocoding provider exhausted its retries."
class RecordLookupExhausted(Step[Lookup]):
    def execute(self, context: Context, input: Lookup) -> StepDecision:
        LOOKUP_EXHAUSTED.publish(context, input.provider)
        return dead_end()


# dex:group group-id:location group-label:"Locate incident"
# dex:explanation text:"Save the first successful location and cancel the other lookups."
class SelectLocation(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.any_of(LOCATED.for_one(), LOOKUP_EXHAUSTED.for_n(3))

    def execute(self, context: Context, input: None) -> StepDecision:
        locations = LOCATED.results(context)
        if not locations:
            PHASE.set(context, "failed")
            ISSUE.set(context, "All geocoding providers exhausted their retries.")
            return force_fail("No geocoding provider returned a location.")
        LOCATION.set(context, locations[0])
        PHASE.set(context, "finding_stations")
        return go_to(FindStations, None).with_canceling_sibling_steps(LocateAddress)


# dex:group group-id:crews group-label:"Select crews"
# dex:explanation text:"Find the five nearest stations and request a crew from each."
class FindStations(Step[None]):
    def __init__(self, http: httpx.AsyncClient | None):
        self.http = http

    def get_step_options(self) -> StepOptions:
        return call_options(15, 3).on_execute_failure_proceed_to(RecordDirectoryFailure)

    async def execute(self, context: AsyncContext, input: None) -> StepDecision:
        assert self.http is not None
        location = LOCATION.get(context)
        response = await self.http.get(
            "/stations/nearest",
            params={"latitude": location.latitude, "longitude": location.longitude},
            timeout=10,
        )
        response.raise_for_status()
        stations = [item["station_id"] for item in response.json()["stations"]]
        if len(stations) != 5 or len(set(stations)) != 5:
            raise ValueError("Expected five distinct stations from the directory.")
        PHASE.set(context, "requesting_crews")
        return go_to_many(
            StepMovement.of(SelectCrews, None),
            *(StepMovement.of(RequestCrew, StationRequest(station)) for station in stations),
        )


# dex:group group-id:crews group-label:"Select crews"
# dex:explanation text:"Record that the five nearest stations could not be retrieved."
class RecordDirectoryFailure(Step[None]):
    def execute(self, context: Context, input: None) -> StepDecision:
        PHASE.set(context, "failed")
        ISSUE.set(context, "The station directory did not return five distinct stations.")
        return force_fail("Station directory lookup failed.")


# dex:group group-id:crews group-label:"Select crews"
# dex:explanation text:"Request a crew with a cancellable HTTP call to one station."
class RequestCrew(Step[StationRequest]):
    def __init__(self, http: httpx.AsyncClient | None):
        self.http = http

    def get_step_options(self) -> StepOptions:
        return call_options(315, 2).on_execute_failure_proceed_to(RecordStationExhausted)

    async def execute(self, context: AsyncContext, input: StationRequest) -> StepDecision:
        assert self.http is not None
        incident = INCIDENT.get(context)
        location = LOCATION.get(context)
        station = quote(input.station_id, safe="")
        response = await self.http.post(
            f"/rostering/stations/{station}/crew-requests",
            json={
                "incident_number": incident.incident_number,
                "latitude": location.latitude,
                "longitude": location.longitude,
            },
            timeout=305,
        )
        response.raise_for_status()
        OFFERED.publish(context, CrewOffer(**response.json()))
        return dead_end()


# dex:group group-id:crews group-label:"Select crews"
# dex:explanation text:"Report that a roster request exhausted its retries without a crew offer."
class RecordStationExhausted(Step[StationRequest]):
    def execute(self, context: Context, input: StationRequest) -> StepDecision:
        STATION_EXHAUSTED.publish(context, input.station_id)
        return dead_end()


# dex:group group-id:crews group-label:"Select crews"
# dex:explanation text:"Commit the first two offers, withdraw the other requests, and start both dispatches."
class SelectCrews(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.any_of(OFFERED.for_n(2), STATION_EXHAUSTED.for_n(4))

    def execute(self, context: Context, input: None) -> StepDecision:
        offers = OFFERED.results(context)
        if not offers:
            PHASE.set(context, "failed")
            ISSUE.set(context, "Fewer than two stations could supply a crew.")
            return force_fail("Two crew offers were unavailable.")
        SELECTED_CREWS.set(context, list(offers))
        PHASE.set(context, "dispatching")
        return go_to_many(
            StepMovement.of(FinishDispatch, None),
            StepMovement.of(DispatchCrew, DispatchOrder(DISPATCH_SLOTS[0], offers[0])),
            StepMovement.of(DispatchCrew, DispatchOrder(DISPATCH_SLOTS[1], offers[1])),
        ).with_canceling_sibling_steps(RequestCrew)


# dex:group group-id:dispatch group-label:"Dispatch crews"
# dex:explanation text:"Dispatch one selected crew with the same reference on every retry."
class DispatchCrew(Step[DispatchOrder]):
    def __init__(self, http: httpx.AsyncClient | None):
        self.http = http

    def get_step_options(self) -> StepOptions:
        return call_options(15, 8).on_execute_failure_proceed_to(RecordDispatchUnconfirmed)

    async def execute(self, context: AsyncContext, input: DispatchOrder) -> StepDecision:
        assert self.http is not None
        incident = INCIDENT.get(context)
        location = LOCATION.get(context)
        offer = input.offer
        reference = dispatch_reference(incident.incident_number, offer.crew_id)
        response = await self.http.post(
            "/dispatch/crews",
            json={
                "reference": reference,
                "incident_number": incident.incident_number,
                "station_id": offer.station_id,
                "crew_id": offer.crew_id,
                "latitude": location.latitude,
                "longitude": location.longitude,
            },
            timeout=10,
        )
        response.raise_for_status()
        receipt = response.json()
        if receipt["reference"] != reference or receipt["crew_id"] != offer.crew_id:
            raise ValueError("Dispatch receipt does not match the requested crew and reference.")
        DISPATCHED.set(context, input.slot, DispatchReceipt(receipt["dispatch_number"], reference, offer))
        DISPATCH_FINISHED.publish(context, True)
        return dead_end()


# dex:group group-id:dispatch group-label:"Dispatch crews"
# dex:explanation text:"Report that a selected crew's dispatch could not be confirmed after retries."
class RecordDispatchUnconfirmed(Step[DispatchOrder]):
    def execute(self, context: Context, input: DispatchOrder) -> StepDecision:
        DISPATCH_FINISHED.publish(context, False)
        return dead_end()


# dex:group group-id:dispatch group-label:"Dispatch crews"
# dex:explanation text:"Wait for both dispatch outcomes and record whether both crews were confirmed."
class FinishDispatch(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(DISPATCH_FINISHED.for_n(2))

    def execute(self, context: Context, input: None) -> StepDecision:
        if not all(DISPATCH_FINISHED.results(context)):
            PHASE.set(context, "dispatch_unconfirmed")
            ISSUE.set(context, "Dispatch retries exhausted for one or more selected crews. The service may have applied the dispatch.")
            return force_fail("One or more dispatches remain unconfirmed.")
        PHASE.set(context, "dispatched")
        return graceful_complete()


class AmbulanceDispatch(Flow[Incident]):
    def __init__(self, http: httpx.AsyncClient | None = None):
        self.start_location_race = StartLocationRace()
        self.locate_address = LocateAddress(http)
        self.record_lookup_exhausted = RecordLookupExhausted()
        self.select_location = SelectLocation()
        self.find_stations = FindStations(http)
        self.record_directory_failure = RecordDirectoryFailure()
        self.request_crew = RequestCrew(http)
        self.record_station_exhausted = RecordStationExhausted()
        self.select_crews = SelectCrews()
        self.dispatch_crew = DispatchCrew(http)
        self.record_dispatch_unconfirmed = RecordDispatchUnconfirmed()
        self.finish_dispatch = FinishDispatch()

    def get_steps(self) -> StepList[Incident]:
        return StepList.start_step(self.start_location_race).other_steps(
            self.locate_address,
            self.record_lookup_exhausted,
            self.select_location,
            self.find_stations,
            self.record_directory_failure,
            self.request_crew,
            self.record_station_exhausted,
            self.select_crews,
            self.dispatch_crew,
            self.record_dispatch_unconfirmed,
            self.finish_dispatch,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            INCIDENT, LOCATION, SELECTED_CREWS, DISPATCHED, PHASE, ISSUE,
            LOCATED, LOOKUP_EXHAUSTED, OFFERED, STATION_EXHAUSTED, DISPATCH_FINISHED,
        )
