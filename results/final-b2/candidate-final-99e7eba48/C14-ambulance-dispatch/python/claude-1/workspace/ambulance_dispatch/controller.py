"""Minimal controller: starts the process, triggers every user action, reads state."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import timedelta

from dex import (
    AsyncClient,
    FlowAlreadyStartedError,
    FlowResult,
    IdReusePolicy,
    StartFlowOptions,
)

from .flow import (
    ADDRESS,
    DISPATCHED_CREWS,
    FAILED_PROVIDERS,
    LOCATION,
    LOCATION_PROVIDER,
    STATIONS,
    STATUS,
    UNAVAILABLE_STATIONS,
    WITHDRAWAL_UNCONFIRMED,
    AmbulanceDispatchFlow,
    Incident,
)
from .services import CrewAnswer, Location, Station


def flow_id_for(incident_number: str) -> str:
    return f"incident-{incident_number}"


@dataclass(frozen=True)
class DispatchView:
    """What dispatchers see."""

    incident_number: str
    address: str
    status: str
    location: Location | None
    location_provider: str | None
    dispatched_crews: list[CrewAnswer] = field(default_factory=list)
    nearest_stations: list[Station] = field(default_factory=list)
    failed_providers: list[str] = field(default_factory=list)
    unavailable_stations: list[str] = field(default_factory=list)
    withdrawal_unconfirmed: bool = False


class DispatchController:
    def __init__(self, client: AsyncClient, flow: AmbulanceDispatchFlow) -> None:
        self.client = client
        self.flow = flow

    async def start_incident(self, incident_number: str, address: str) -> str:
        """Start dispatching for an incident. Repeating the call is harmless."""
        flow_id = flow_id_for(incident_number)
        options = StartFlowOptions(
            request_id=f"start-{flow_id}",
            ignore_already_started=True,
            id_reuse_policy=IdReusePolicy.DISALLOW,
        )
        try:
            await self.client.start_flow(
                self.flow, flow_id, Incident(incident_number, address), options
            )
        except FlowAlreadyStartedError:
            pass  # same incident already running: one dispatch per incident
        return flow_id

    async def provide_manual_location(
        self, incident_number: str, location: Location
    ) -> bool:
        return await self.client.invoke_rpc(
            self.flow.provide_manual_location, flow_id_for(incident_number), location
        )

    async def retry_dispatch(self, incident_number: str) -> bool:
        return await self.client.invoke_rpc(
            self.flow.retry_dispatch, flow_id_for(incident_number)
        )

    async def read_state(self, incident_number: str) -> DispatchView:
        values = await self.client.get_attributes(
            flow_id_for(incident_number),
            ADDRESS, STATUS, LOCATION, LOCATION_PROVIDER, DISPATCHED_CREWS,
            STATIONS, FAILED_PROVIDERS, UNAVAILABLE_STATIONS, WITHDRAWAL_UNCONFIRMED,
        )
        return DispatchView(
            incident_number=incident_number,
            address=values.get(ADDRESS) or "",
            status=values.get(STATUS) or "",
            location=values.get(LOCATION),
            location_provider=values.get(LOCATION_PROVIDER) or None,
            dispatched_crews=values.get(DISPATCHED_CREWS) or [],
            nearest_stations=values.get(STATIONS) or [],
            failed_providers=values.get(FAILED_PROVIDERS) or [],
            unavailable_stations=values.get(UNAVAILABLE_STATIONS) or [],
            withdrawal_unconfirmed=bool(values.get(WITHDRAWAL_UNCONFIRMED)),
        )

    async def wait_until_finished(
        self, incident_number: str, timeout: timedelta = timedelta(seconds=60)
    ) -> FlowResult:
        return await self.client.wait_for_flow(flow_id_for(incident_number), timeout)
