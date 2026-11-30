"""A minimal controller: start an application, withdraw or decide it, and read its state."""

from __future__ import annotations

import os
from dataclasses import dataclass

from dex import (
    AsyncClient,
    BlobCacheConfig,
    ClientOptions,
    FlowAlreadyStartedError,
    FlowNotActiveOrNotFoundError,
    FlowNotFoundError,
    Registry,
    open_blob_cache,
)

from adoption_applications.adoption_application_flow import (
    APPLICATION_STATUS,
    STOPPED_VISIT_FLOW_ID,
    AdoptionApplication,
    AdoptionApplicationFlow,
    CounselorDecision,
)
from adoption_applications.home_visit_flow import HomeVisitFlow
from adoption_applications.visit_service import HomeVisitService


def application_flow_id(application_number: str) -> str:
    return f"adoption-{application_number}"


@dataclass(frozen=True)
class ApplicationState:
    status: str | None
    stopped_visit_number: str | None


class AdoptionController:
    def __init__(self, client: AsyncClient, flow: AdoptionApplicationFlow) -> None:
        self.client = client
        self.flow = flow

    async def start_application(self, application: AdoptionApplication) -> str:
        """Starts one run per application number; a repeated start starts nothing new."""
        flow_id = application_flow_id(application.application_number)
        try:
            await self.client.start_flow(self.flow, flow_id, application)
        except FlowAlreadyStartedError:
            pass
        return flow_id

    async def withdraw_application(self, application_number: str, reason: str) -> bool:
        """Withdraws; returns False when the application was already closed (nothing changes)."""
        try:
            await self.client.invoke_rpc(
                self.flow.withdraw_application, application_flow_id(application_number), reason
            )
        except FlowNotActiveOrNotFoundError:
            return False
        return True

    async def decide_application(
        self, application_number: str, decision: CounselorDecision
    ) -> None:
        """Sends the counselor's decision to the application."""
        await self.client.invoke_rpc(
            self.flow.decide_application, application_flow_id(application_number), decision
        )

    async def read_application_state(self, application_number: str) -> ApplicationState | None:
        """Reads the status and, after a withdrawal, the stopped visit number."""
        try:
            values = await self.client.get_attributes(
                application_flow_id(application_number),
                APPLICATION_STATUS,
                STOPPED_VISIT_FLOW_ID,
            )
        except FlowNotFoundError:
            return None
        return ApplicationState(
            status=values.get(APPLICATION_STATUS),
            stopped_visit_number=values.get(STOPPED_VISIT_FLOW_ID),
        )


def new_adoption_controller(
    server_address: str = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801"),
) -> AdoptionController:
    visits = HomeVisitService()
    home_visit_flow = HomeVisitFlow(visits)
    # The Flow receives a Client provider in its constructor; it is called only during execute.
    holder: list[AsyncClient] = []

    def client_provider() -> AsyncClient:
        if not holder:
            raise RuntimeError("the Dex Client is not open yet")
        return holder[0]

    application_flow = AdoptionApplicationFlow(client_provider, home_visit_flow, visits)
    cache = open_blob_cache(BlobCacheConfig(directory=".dex-blob-cache/adoption", max_bytes=1 << 28))
    # RunHomeVisit stops the visit from an async execute, so the Registry accepts async handlers.
    client = AsyncClient(
        Registry([application_flow, home_visit_flow], allow_async_handlers=True),
        cache,
        ClientOptions(server_address=server_address),
    )
    holder.append(client)
    return AdoptionController(client, application_flow)
