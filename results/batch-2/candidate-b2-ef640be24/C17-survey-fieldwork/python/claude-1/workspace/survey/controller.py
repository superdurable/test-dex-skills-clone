"""Minimal controller: starts the process, triggers every user action, reads its state.

Run against a local Dex:  dexcli dev   then   uv run python -m survey.controller
"""

import asyncio
import sys
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    FlowAlreadyStartedError, FlowNotFoundError, FlowStatus, IdReusePolicy,
    LongPollTimeoutError, StartFlowOptions, StopFlowOptions, StopType,
)

from .app import SurveyApp, running_app
from .fieldwork_flow import (
    FIELDWORK_OUTCOME, FIELDWORK_REQUEST, FieldworkRequest, start_fieldwork,
)
from .models import FieldworkOutcome, StudyReport
from .study_flow import FIELDWORK_RESULTS, STUDY_REPORT, STUDY_STATUS, StudyRequest


class StudyNumberTaken(Exception):
    pass


@dataclass(frozen=True)
class FieldworkView:
    fieldwork_number: str
    status: FlowStatus
    request: FieldworkRequest | None
    outcome: FieldworkOutcome | None


class Controller:
    def __init__(self, app: SurveyApp) -> None:
        self.app = app

    # --- study actions -------------------------------------------------------

    async def start_study(self, request: StudyRequest) -> str:
        """Start a study. The study number is the Flow ID. Re-sending is safe."""
        options = StartFlowOptions(
            request_id=f"start-study-{request.study_number}",
            ignore_already_started=True,
            id_reuse_policy=IdReusePolicy.DISALLOW,
        )
        try:
            return await self.app.client.start_flow(
                self.app.study_flow, request.study_number, request, options
            )
        except FlowAlreadyStartedError as error:
            raise StudyNumberTaken(request.study_number) from error

    async def read_study_status(self, study_number: str) -> str | None:
        try:
            values = await self.app.client.get_attributes(study_number, STUDY_STATUS)
        except FlowNotFoundError:
            return None
        return values.get(STUDY_STATUS)

    async def read_study_report(self, study_number: str) -> StudyReport | None:
        """The researchers' report. None until the study has closed."""
        try:
            values = await self.app.client.get_attributes(study_number, STUDY_REPORT)
        except FlowNotFoundError:
            return None
        return values.get(STUDY_REPORT)

    async def read_ended_panels(self, study_number: str) -> list[str]:
        """Progress of an open study: the panels whose fieldwork has ended so far."""
        values = await self.app.client.get_attributes(study_number, FIELDWORK_RESULTS)
        return sorted(values.get(FIELDWORK_RESULTS) or {})

    async def wait_for_study_report(self, study_number: str, seconds: int) -> StudyReport | None:
        try:
            await self.app.client.wait_for_flow(study_number, timedelta(seconds=seconds))
        except LongPollTimeoutError:
            return None
        return await self.read_study_report(study_number)

    # --- fieldwork actions (the fieldwork team and other teams) ---------------

    async def start_fieldwork_directly(self, number: str, panel: str, questionnaire: str) -> str:
        return await start_fieldwork(
            self.app.client, self.app.fieldwork_flow, number, FieldworkRequest(panel, questionnaire)
        )

    async def lookup_fieldwork(self, number: str) -> FieldworkView | None:
        client = self.app.client
        try:
            info = await client.describe_flow(number)
            values = await client.get_attributes(number, FIELDWORK_REQUEST, FIELDWORK_OUTCOME)
        except FlowNotFoundError:
            return None
        return FieldworkView(
            number, info.status, values.get(FIELDWORK_REQUEST), values.get(FIELDWORK_OUTCOME)
        )

    async def retry_fieldwork(self, number: str, retry_id: str) -> str | None:
        """Start an ended fieldwork again, same number and request. retry_id makes it idempotent."""
        view = await self.lookup_fieldwork(number)
        if view is None or view.request is None:
            return None
        return await start_fieldwork(
            self.app.client, self.app.fieldwork_flow, number, view.request,
            request_id=f"retry-{number}-{retry_id}", allow_restart=True,
        )

    async def stop_fieldwork(self, number: str) -> None:
        await self.app.client.stop_flow(number, StopFlowOptions(StopType.CANCEL, reason="stopped by team"))

    async def wait_for_fieldwork(self, number: str, seconds: int) -> FieldworkView | None:
        try:
            await self.app.client.wait_for_flow(number, timedelta(seconds=seconds))
        except LongPollTimeoutError:
            pass
        return await self.lookup_fieldwork(number)


async def demo(server_address: str) -> None:
    import uuid

    run = uuid.uuid4().hex[:6]
    async with running_app(server_address) as app:
        controller = Controller(app)

        full = StudyRequest(f"full-{run}", "Q-brand-2026", "full", ["north", "south", "east-fail"])
        await controller.start_study(full)
        print("full study report:", await controller.wait_for_study_report(full.study_number, 30))

        quick = StudyRequest(
            f"quick-{run}", "Q-brand-2026", "quick", ["a-slow", "b-slow", "c", "d", "e"]
        )
        await controller.start_study(quick)
        print("quick study report:", await controller.wait_for_study_report(quick.study_number, 30))
        print("quick study status:", await controller.read_study_status(quick.study_number))
        stopped = (await controller.read_study_report(quick.study_number)).stopped_fieldwork_numbers
        for number in stopped:
            print("stopped fieldwork:", await controller.lookup_fieldwork(number))

        direct = f"direct-{run}"
        await controller.start_fieldwork_directly(direct, "west-fail", "Q-direct")
        print("direct fieldwork:", await controller.wait_for_fieldwork(direct, 30))
        print("retried:", await controller.retry_fieldwork(direct, "1"))
        print("after retry:", await controller.wait_for_fieldwork(direct, 30))

        slow = f"slow-{run}"
        await controller.start_fieldwork_directly(slow, "north-slow", "Q-direct")
        await controller.stop_fieldwork(slow)
        print("stopped directly:", await controller.wait_for_fieldwork(slow, 30))

        bad = StudyRequest(f"bad-{run}", "Q", "full", ["only-one"])
        await controller.start_study(bad)
        print("rejected study status:", await controller.wait_for_study_report(bad.study_number, 10), await controller.read_study_status(bad.study_number))


if __name__ == "__main__":
    asyncio.run(demo(sys.argv[1] if len(sys.argv) > 1 else "localhost:8801"))
