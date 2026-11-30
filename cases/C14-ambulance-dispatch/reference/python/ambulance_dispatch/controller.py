"""A minimal controller: start one dispatch per incident and read what dispatchers see."""

from __future__ import annotations

import os
from dataclasses import dataclass, field

from dex import (
    BlobCacheConfig,
    Client,
    ClientOptions,
    FlowAlreadyStartedError,
    Registry,
    open_blob_cache,
)

from ambulance_dispatch.ambulance_dispatch_flow import (
    DISPATCHED_CREWS,
    INCIDENT_LOCATION,
    LOCATION_PROVIDER,
    AmbulanceDispatchFlow,
    DispatchedCrew,
    IncidentReport,
)
from ambulance_dispatch.dispatch_services import (
    DispatchService,
    GeocodingService,
    Location,
    RosteringService,
    StationDirectory,
)


@dataclass(frozen=True)
class IncidentDispatchView:
    location: Location | None
    location_provider: str | None
    dispatched_crews: list[DispatchedCrew] = field(default_factory=list)


def incident_flow_id(incident_number: str) -> str:
    return f"incident-{incident_number}"


class AmbulanceDispatchController:
    def __init__(self, client: Client, flow: AmbulanceDispatchFlow) -> None:
        self.client = client
        self.flow = flow

    def report_incident(self, incident: IncidentReport) -> str:
        """Starts one dispatch per incident; reporting the same incident again starts nothing new."""
        flow_id = incident_flow_id(incident.incident_number)
        try:
            self.client.start_flow(self.flow, flow_id, incident)
        except FlowAlreadyStartedError:
            pass
        return flow_id

    def read_dispatch(self, incident_number: str) -> IncidentDispatchView:
        """Reads the location used, the provider that found it, and the dispatched crews."""
        values = self.client.get_attributes(
            incident_flow_id(incident_number),
            INCIDENT_LOCATION,
            LOCATION_PROVIDER,
            DISPATCHED_CREWS,
        )
        return IncidentDispatchView(
            location=values.get(INCIDENT_LOCATION),
            location_provider=values.get(LOCATION_PROVIDER),
            dispatched_crews=values.get(DISPATCHED_CREWS) or [],
        )


def new_ambulance_dispatch_controller(
    server_address: str = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801"),
) -> AmbulanceDispatchController:
    flow = AmbulanceDispatchFlow(
        GeocodingService(),
        StationDirectory(),
        RosteringService(),
        DispatchService(),
    )
    cache = open_blob_cache(
        BlobCacheConfig(directory=".dex-blob-cache/ambulance-dispatch", max_bytes=1 << 28)
    )
    client = Client(Registry([flow]), cache, ClientOptions(server_address=server_address))
    return AmbulanceDispatchController(client, flow)
