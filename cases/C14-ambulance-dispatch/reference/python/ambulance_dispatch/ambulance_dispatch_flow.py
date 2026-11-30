"""AmbulanceDispatchFlow: locate the address with three providers, then dispatch the first two of five crews."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import timedelta
from typing import Callable

from dex import (
    Attribute,
    Context,
    Flow,
    Join,
    JoinRound,
    PersistenceSchema,
    RetryPolicy,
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
)

from ambulance_dispatch.dispatch_services import (
    GEOCODING_PROVIDERS,
    CrewOffer,
    DispatchService,
    GeocodingService,
    Location,
    RosteringService,
    StationDirectory,
)

STATIONS_ASKED = 5
CREWS_DISPATCHED = 2


@dataclass(frozen=True)
class IncidentReport:
    incident_number: str = field(metadata={"dex_json_name": "incidentNumber"})
    caller_address: str = field(metadata={"dex_json_name": "callerAddress"})


@dataclass(frozen=True)
class AddressLookup:
    incident_number: str = field(metadata={"dex_json_name": "incidentNumber"})
    caller_address: str = field(metadata={"dex_json_name": "callerAddress"})
    provider: str


@dataclass(frozen=True)
class LocatedIncident:
    incident_number: str = field(metadata={"dex_json_name": "incidentNumber"})
    location: Location


@dataclass(frozen=True)
class CrewRequest:
    incident_number: str = field(metadata={"dex_json_name": "incidentNumber"})
    station_id: str = field(metadata={"dex_json_name": "stationId"})
    round: JoinRound


@dataclass(frozen=True)
class CrewSelection:
    incident_number: str = field(metadata={"dex_json_name": "incidentNumber"})
    location: Location
    round: JoinRound


@dataclass(frozen=True)
class CrewDispatch:
    incident_number: str = field(metadata={"dex_json_name": "incidentNumber"})
    location: Location
    crews: list[CrewOffer]


@dataclass(frozen=True)
class DispatchedCrew:
    station_id: str = field(metadata={"dex_json_name": "stationId"})
    crew_id: str = field(metadata={"dex_json_name": "crewId"})
    arrival_estimate_minutes: int = field(metadata={"dex_json_name": "arrivalEstimateMinutes"})
    dispatch_reference: str = field(metadata={"dex_json_name": "dispatchReference"})


INCIDENT_LOCATION = Attribute("incident-location", Location)
LOCATION_PROVIDER = Attribute("location-provider", str)
DISPATCHED_CREWS = Attribute("dispatched-crews", list[DispatchedCrew])
# One round: five station branches and the join that takes the first two offers.
CREW_OFFERED = Join("crew-offered", CrewOffer)


def build_crew_request(
    incident_number: str, station_id: str
) -> Callable[[JoinRound], StepMovement[CrewRequest]]:
    return lambda join_round: StepMovement.of(
        RequestCrew, CrewRequest(incident_number, station_id, join_round)
    )


# dex:group group-id:locate group-label:"Locate address"
# dex:explanation text:"Ask the three geocoding providers for the caller's address at the same time."
class StartLocating(Step[IncidentReport]):
    def execute(self, context: Context, input: IncidentReport) -> StepDecision:
        return go_to_many(
            *(
                StepMovement.of(
                    LocateAddress,
                    AddressLookup(input.incident_number, input.caller_address, provider),
                )
                for provider in GEOCODING_PROVIDERS
            )
        )


# dex:group group-id:locate group-label:"Locate address"
# dex:explanation text:"Locate the address with one provider; the first location found ends the other lookups."
class LocateAddress(Step[AddressLookup]):
    def __init__(self, geocoding: GeocodingService) -> None:
        self.geocoding = geocoding

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=5),
            heartbeat_timeout=timedelta(minutes=5),
            execute_retry=RetryPolicy(initial_interval=timedelta(seconds=2), maximum_attempts=3),
        ).on_execute_failure_proceed_to(RecordProviderFailure)

    def execute(self, context: Context, input: AddressLookup) -> StepDecision:
        location = self.geocoding.locate_address(
            input.provider, input.caller_address, context.is_cancellation_requested
        )
        INCIDENT_LOCATION.set(context, location)
        LOCATION_PROVIDER.set(context, input.provider)
        return go_to(
            AskStations, LocatedIncident(input.incident_number, location)
        ).with_canceling_sibling_steps(LocateAddress)


# dex:group group-id:locate group-label:"Locate address"
# dex:explanation text:"Give up on a provider that keeps failing; the other lookups still count."
class RecordProviderFailure(Step[AddressLookup]):
    def execute(self, context: Context, input: AddressLookup) -> StepDecision:
        print(f"geocoding provider {input.provider} gave up on incident {input.incident_number}")
        return dead_end()


# dex:group group-id:crews group-label:"Request crews"
# dex:explanation text:"Ask the five nearest stations for a crew and wait for the first two offers."
class AskStations(Step[LocatedIncident]):
    def __init__(self, stations: StationDirectory) -> None:
        self.stations = stations

    def execute(self, context: Context, input: LocatedIncident) -> StepDecision:
        station_ids = self.stations.nearest_stations(input.location, STATIONS_ASKED)
        return go_to_many(
            *CREW_OFFERED.fork(
                context,
                [build_crew_request(input.incident_number, station_id) for station_id in station_ids],
                lambda join_round: StepMovement.of(
                    AcceptFirstTwoCrews,
                    CrewSelection(input.incident_number, input.location, join_round),
                ),
            )
        )


# dex:group group-id:crews group-label:"Request crews"
# dex:explanation text:"Ask one station's rostering system for a crew and its arrival estimate."
class RequestCrew(Step[CrewRequest]):
    def __init__(self, rostering: RosteringService) -> None:
        self.rostering = rostering

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=10),
            heartbeat_timeout=timedelta(minutes=10),
        )

    def execute(self, context: Context, input: CrewRequest) -> StepDecision:
        offer = self.rostering.request_crew(
            input.station_id, input.incident_number, context.is_cancellation_requested
        )
        return CREW_OFFERED.end_branch(context, input.round, offer)


# dex:group group-id:crews group-label:"Request crews"
# dex:explanation text:"Take the first two crew offers and withdraw the requests to the other stations."
class AcceptFirstTwoCrews(Step[CrewSelection]):
    def wait_for(self, context: Context, input: CrewSelection) -> Wait:
        return Wait.until(CREW_OFFERED.for_branches(input.round, CREWS_DISPATCHED))

    def execute(self, context: Context, input: CrewSelection) -> StepDecision:
        # A cancelling round is never reset: canceled stations never report.
        crews = list(CREW_OFFERED.branch_results(context, input.round))
        return go_to(
            DispatchCrews, CrewDispatch(input.incident_number, input.location, crews)
        ).with_canceling_sibling_steps(RequestCrew)


# dex:group group-id:dispatch group-label:"Dispatch"
# dex:explanation text:"Dispatch both accepted crews with a stable reference per crew and record them."
class DispatchCrews(Step[CrewDispatch]):
    def __init__(self, dispatch: DispatchService) -> None:
        self.dispatch = dispatch

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(minutes=1))

    def execute(self, context: Context, input: CrewDispatch) -> StepDecision:
        dispatched: list[DispatchedCrew] = []
        for crew in input.crews:
            reference = f"{context.flow_id}-crew-{crew.station_id}"
            self.dispatch.dispatch_crew(input.incident_number, crew, input.location, reference)
            dispatched.append(
                DispatchedCrew(
                    station_id=crew.station_id,
                    crew_id=crew.crew_id,
                    arrival_estimate_minutes=crew.arrival_estimate_minutes,
                    dispatch_reference=reference,
                )
            )
        DISPATCHED_CREWS.set(context, dispatched)
        return graceful_complete(dispatched)


class AmbulanceDispatchFlow(Flow[IncidentReport]):
    def __init__(
        self,
        geocoding: GeocodingService,
        stations: StationDirectory,
        rostering: RosteringService,
        dispatch: DispatchService,
    ) -> None:
        self.start_locating = StartLocating()
        self.locate_address = LocateAddress(geocoding)
        self.record_provider_failure = RecordProviderFailure()
        self.ask_stations = AskStations(stations)
        self.request_crew = RequestCrew(rostering)
        self.accept_first_two_crews = AcceptFirstTwoCrews()
        self.dispatch_crews = DispatchCrews(dispatch)

    def get_steps(self) -> StepList[IncidentReport]:
        return StepList.start_step(self.start_locating).other_steps(
            self.locate_address,
            self.record_provider_failure,
            self.ask_stations,
            self.request_crew,
            self.accept_first_two_crews,
            self.dispatch_crews,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            INCIDENT_LOCATION, LOCATION_PROVIDER, DISPATCHED_CREWS, CREW_OFFERED
        )
