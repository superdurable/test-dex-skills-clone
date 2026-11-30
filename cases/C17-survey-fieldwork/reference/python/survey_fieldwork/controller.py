"""A minimal controller: start a study and read its report.

It also starts, looks up, and stops one fieldwork by its number, as the other teams do in their
own system.
"""

from __future__ import annotations

import asyncio
import json
import os
import urllib.request
from dataclasses import dataclass

from dex import (
    AsyncClient,
    BlobCacheConfig,
    ClientOptions,
    FlowAlreadyStartedError,
    FlowStatus,
    IdReusePolicy,
    Registry,
    StartFlowOptions,
    StopFlowOptions,
    StopType,
    open_blob_cache,
)

from survey_fieldwork.fieldwork_client import start_fieldwork_run
from survey_fieldwork.fieldwork_flow import FieldworkFlow, fieldwork_response_count
from survey_fieldwork.panel_service import PanelService
from survey_fieldwork.survey_models import (
    FIELDWORK_FLOW_TYPE,
    MAX_PANELS,
    MIN_PANELS,
    FieldworkRequest,
    StudyReport,
    SurveyStudy,
    fieldwork_number_of,
    fieldwork_start_request_id,
    request_id_of,
)
from survey_fieldwork.survey_study_flow import SurveyStudyFlow, study_report


class StudyConflictError(Exception):
    """The study number already belongs to a different study request."""


class FieldworkConflictError(Exception):
    """The fieldwork number already belongs to a different fieldwork request."""


@dataclass(frozen=True)
class FieldworkView:
    """What the fieldwork team sees when it looks up one fieldwork by its number."""

    fieldwork_number: str
    status: str
    response_count: int | None = None


def study_flow_id(study_number: str) -> str:
    return f"study-{study_number}"


class SurveyStudyController:
    def __init__(
        self, client: AsyncClient, study_flow: SurveyStudyFlow, fieldwork_flow: FieldworkFlow
    ) -> None:
        self.client = client
        self.study_flow = study_flow
        self.fieldwork_flow = fieldwork_flow

    async def start_study(self, study: SurveyStudy) -> str:
        """Starts one run per study number; a retry of the same request starts nothing new."""
        if not MIN_PANELS <= len(study.panel_ids) <= MAX_PANELS:
            raise ValueError(f"a study needs {MIN_PANELS} to {MAX_PANELS} panels")
        flow_id = study_flow_id(study.study_number)
        try:
            await self.client.start_flow(
                self.study_flow,
                flow_id,
                study,
                StartFlowOptions(
                    id_reuse_policy=IdReusePolicy.DISALLOW,
                    request_id=request_id_of(
                        "start-study",
                        study.study_number,
                        study.questionnaire,
                        study.kind,
                        study.panel_ids,
                    ),
                    ignore_already_started=True,
                ),
            )
        except FlowAlreadyStartedError as error:
            raise StudyConflictError(flow_id) from error
        return flow_id

    async def read_report(self, study_number: str) -> StudyReport | None:
        """Reads the report as it stands now; it is final once ``closed`` is true."""
        values = await self.client.get_attributes(study_flow_id(study_number), study_report)
        return values.get(study_report)

    async def read_final_report(self, study_number: str) -> StudyReport | None:
        """Waits until the study closes, then reads its final report."""
        await self.client.wait_for_flow(study_flow_id(study_number))
        return await self.read_report(study_number)

    async def start_fieldwork_directly(
        self, fieldwork_number: str, questionnaire: str, panel_id: str
    ) -> None:
        """Another team starts fieldwork under its own number, with the same 30-day limit.

        No study tracks it, so it reports to nobody.
        """
        request = FieldworkRequest(fieldwork_number, questionnaire, panel_id)
        try:
            await start_fieldwork_run(
                self.client,
                self.fieldwork_flow,
                request,
                fieldwork_start_request_id(request),
                IdReusePolicy.DISALLOW,
            )
        except FlowAlreadyStartedError as error:
            raise FieldworkConflictError(fieldwork_number) from error

    async def look_up_fieldwork(self, fieldwork_number: str) -> FieldworkView:
        """Shows the latest run of one fieldwork number, as the fieldwork team sees it."""
        info = await self.client.describe_flow(fieldwork_number)
        if info.flow_type != FIELDWORK_FLOW_TYPE:
            raise ValueError(f"{fieldwork_number} is not a fieldwork number")
        if info.status is not FlowStatus.COMPLETED:
            return FieldworkView(fieldwork_number, info.status.value)
        values = await self.client.get_attributes(fieldwork_number, fieldwork_response_count)
        return FieldworkView(fieldwork_number, info.status.value, values.get(fieldwork_response_count))

    async def stop_fieldwork(self, fieldwork_number: str) -> None:
        """Stops the latest run of one fieldwork number, as the fieldwork team does.

        A study that claimed that run records it as canceled at its next reconcile read.
        """
        await self.client.stop_flow(
            fieldwork_number,
            StopFlowOptions(type=StopType.CANCEL, reason="stopped by the fieldwork team"),
        )


def new_survey_study_controller(
    server_address: str = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801"),
) -> SurveyStudyController:
    clients: list[AsyncClient] = []
    study_flows: list[SurveyStudyFlow] = []
    # Both Flows reach the Client lazily; it exists before any Step runs.
    fieldwork_flow = FieldworkFlow(PanelService(), lambda: clients[0], lambda: study_flows[0])
    study_flow = SurveyStudyFlow(fieldwork_flow, lambda: clients[0])
    study_flows.append(study_flow)
    cache = open_blob_cache(
        BlobCacheConfig(directory=".dex-blob-cache/survey-study", max_bytes=1 << 28)
    )
    # Steps call the Client from an async Execute, so the Registry accepts async handlers.
    registry = Registry([fieldwork_flow, study_flow], allow_async_handlers=True)
    client = AsyncClient(registry, cache, ClientOptions(server_address=server_address))
    clients.append(client)
    return SurveyStudyController(client, study_flow, fieldwork_flow)


def make_panel_fieldwork_fail(panel_id: str) -> None:
    """Asks the provided panel service to fail the fieldwork it starts for this panel (SERVICES.md)."""
    fault = {
        "service": "panel",
        "endpoint": "start_fieldwork",
        "mode": "fieldwork_fails",
        "for": "30d",
        "match": {"panel_id": panel_id},
    }
    request = urllib.request.Request(
        os.environ["DEX_TEST_SERVICES_URL"].rstrip("/") + "/_control/faults",
        data=json.dumps(fault).encode(),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=10):
        pass


async def run_demo() -> None:
    controller = new_survey_study_controller()
    make_panel_fieldwork_fail("central-closed")
    panel_ids = ["north", "south", "east", "west", "central-closed"]
    await controller.start_study(SurveyStudy("S-1001", "Q-commute", "full", panel_ids))
    await controller.start_study(SurveyStudy("S-1002", "Q-commute", "quick", panel_ids))
    print("fieldwork lookup", await controller.look_up_fieldwork(fieldwork_number_of("S-1001", "north")))
    print("full study report", await controller.read_final_report("S-1001"))
    print("quick study report", await controller.read_final_report("S-1002"))


if __name__ == "__main__":
    asyncio.run(run_demo())
