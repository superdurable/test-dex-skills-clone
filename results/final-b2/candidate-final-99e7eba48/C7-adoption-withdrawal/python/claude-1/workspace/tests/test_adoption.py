"""Journeys against a real local Dex Server (`dexcli dev`, default port 8801)."""
import asyncio
import uuid

import pytest
import pytest_asyncio
from dex import DexServiceError, StepExecutionId, TimerId

from adoption.composition import start_app
from adoption.controller import AdoptionController
from adoption.home_visit_flow import DEADLINE_TIMER_ID


@pytest_asyncio.fixture(scope="session", loop_scope="session")
async def controller(tmp_path_factory):
    app = await start_app(blob_cache_dir=str(tmp_path_factory.mktemp("blob")))
    yield AdoptionController(app)
    await app.close()


def number(suffix: str = "") -> str:
    return f"t-{uuid.uuid4().hex[:8]}{suffix}"


async def test_passed_visit_then_decline(controller):
    n = number()
    await controller.submit_application(n, "Ana", "Dog")
    await controller.wait_for_status(n, {"awaiting_counselor"})
    assert (await controller.decide_application(n, False, "no fence")).startswith("accepted")
    state = await controller.wait_for_status(n, {"declined"})
    assert state.decision_note == "no fence"


async def test_failed_visit_declines(controller):
    n = number("-fail")
    await controller.submit_application(n, "Ben", "Cat")
    await controller.wait_for_status(n, {"declined"})


async def test_withdraw_during_visit_stops_the_visit(controller):
    n = number("-slow")
    await controller.submit_application(n, "Cy", "Rabbit")
    await controller.wait_for_status(n, {"awaiting_visit"})
    assert await controller.withdraw_application(n) == "withdrawn"
    for _ in range(40):
        state = await controller.get_application_state(n)
        if state.visit_stop_outcome == "stopped":
            break
        await asyncio.sleep(0.25)
    assert state.status == "withdrawn" and state.stopped_visit == f"visit-{n}"


async def test_withdraw_during_review_and_after_decision(controller):
    a = number()
    await controller.submit_application(a, "Di", "Dog")
    await controller.wait_for_status(a, {"awaiting_counselor"})
    assert await controller.withdraw_application(a) == "withdrawn"
    state = await controller.wait_for_status(a, {"withdrawn"})
    assert state.stopped_visit == ""
    b = number()
    await controller.submit_application(b, "Ed", "Cat")
    await controller.wait_for_status(b, {"awaiting_counselor"})
    await controller.decide_application(b, True)
    await controller.wait_for_status(b, {"approved"})
    assert await controller.withdraw_application(b) == "no_change"
    assert (await controller.get_application_state(b)).status == "approved"


async def test_partner_visit_ends_after_21_days(controller):
    v = number("-slow")
    await controller.start_home_visit(v, "Partner applicant", "Hamster")
    for _ in range(40):  # the deadline Timer exists once the Step has started waiting
        try:
            await controller.app.client.skip_timer(
                v, StepExecutionId("VisitDeadline"), TimerId(condition_id=DEADLINE_TIMER_ID)
            )
            break
        except DexServiceError:
            await asyncio.sleep(0.25)
    for _ in range(40):
        state = await controller.get_visit_state(v)
        if state.state == "failed":
            break
        await asyncio.sleep(0.25)
    assert state.state == "failed" and "21 days" in state.detail
