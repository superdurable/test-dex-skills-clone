"""Minimal controller: starts the process, triggers every user action, reads state.

No UI and no auth here; a real boundary must authorize each caller before
calling these (applicant: withdraw; counselor: approve/decline; staff: read).
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import timedelta

from dex import (
    AsyncClient,
    AttributeMatch,
    FlowNotActiveOrNotFoundError,
    IdReusePolicy,
    StartFlowOptions,
    WaitForAttributeOptions,
)

from .adoption_application_flow import (
    ANIMAL,
    APPLICANT,
    DECISION_NOTE,
    STATUS,
    STOPPED_VISIT_NUMBER,
    VISIT_NUMBER,
    AdoptionApplication,
    AWAITING_HOME_VISIT,
    CounselorNote,
    RpcAnswer,
    WithdrawalRequest,
    application_flow_id,
)
from .app import AdoptionFlows
from .home_visit_flow import VISIT_APPLICATION, VISIT_STATUS, HomeVisitRequest, start_home_visit


@dataclass(frozen=True)
class ApplicationState:
    application_number: str
    status: str
    applicant: str
    animal: str
    visit_number: str
    stopped_visit_number: str  # empty unless a withdrawal stopped a running visit
    decision_note: str


@dataclass(frozen=True)
class VisitState:
    visit_number: str
    status: str
    application_number: str


class AdoptionController:
    def __init__(self, flows: AdoptionFlows, client: AsyncClient) -> None:
        self._flows = flows
        self._client = client

    async def submit_application(self, request: AdoptionApplication) -> str:
        """Start the application. Safe to repeat for the same application number."""
        options = StartFlowOptions(
            request_id=f"submit-{request.application_number}",
            ignore_already_started=True,
            id_reuse_policy=IdReusePolicy.DISALLOW,
        ).with_attribute(STATUS, AWAITING_HOME_VISIT)
        return await self._client.start_flow(
            self._flows.application, application_flow_id(request.application_number), request, options
        )

    async def start_partner_home_visit(self, request: HomeVisitRequest) -> str:
        """A partner shelter's own visit, with no application behind it."""
        return await start_home_visit(self._client, self._flows.home_visit, request)

    async def approve(self, application_number: str, note: str = "") -> RpcAnswer:
        return await self._invoke(
            application_number, self._flows.application.approve_application, CounselorNote(note)
        )

    async def decline(self, application_number: str, note: str = "") -> RpcAnswer:
        return await self._invoke(
            application_number, self._flows.application.decline_application, CounselorNote(note)
        )

    async def withdraw(self, application_number: str, reason: str = "") -> RpcAnswer:
        return await self._invoke(
            application_number,
            self._flows.application.withdraw_application_request,
            WithdrawalRequest(reason),
        )

    async def _invoke(self, application_number: str, method, payload) -> RpcAnswer:
        try:
            return await self._client.invoke_rpc(
                method, application_flow_id(application_number), payload
            )
        except FlowNotActiveOrNotFoundError:
            # The application is already closed: the command changes nothing.
            return RpcAnswer(False, (await self.get_application_state(application_number)).status)

    async def get_application_state(self, application_number: str) -> ApplicationState:
        v = await self._client.get_attributes(
            application_flow_id(application_number),
            STATUS, APPLICANT, ANIMAL, VISIT_NUMBER, STOPPED_VISIT_NUMBER, DECISION_NOTE,
        )
        return ApplicationState(
            application_number,
            v.get(STATUS, ""),
            v.get(APPLICANT, ""),
            v.get(ANIMAL, ""),
            v.get(VISIT_NUMBER, ""),
            v.get(STOPPED_VISIT_NUMBER, ""),
            v.get(DECISION_NOTE, ""),
        )

    async def get_visit_state(self, visit_number: str) -> VisitState:
        v = await self._client.get_attributes(visit_number, VISIT_STATUS, VISIT_APPLICATION)
        return VisitState(visit_number, v.get(VISIT_STATUS, ""), v.get(VISIT_APPLICATION, ""))

    async def wait_for_status(self, application_number: str, status: str, timeout: timedelta) -> None:
        """Wait for an open application to show a status."""
        await self._client.wait_for_attribute_match(
            application_flow_id(application_number),
            STATUS,
            AttributeMatch.equal_to(status),
            WaitForAttributeOptions(request_timeout=timeout),
        )

    async def wait_until_closed(self, application_number: str, timeout: timedelta) -> ApplicationState:
        """Wait for the application to reach a final status, then return its state."""
        await self._client.wait_for_flow(application_flow_id(application_number), timeout)
        return await self.get_application_state(application_number)
