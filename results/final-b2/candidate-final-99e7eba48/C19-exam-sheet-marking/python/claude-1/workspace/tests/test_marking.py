import asyncio
from datetime import timedelta
from uuid import uuid4

import pytest
from dex import FlowStatus

from marking.controller import MarkingController
from marking.models import ACCEPTED, SESSION_ENDED, SESSION_FULL, Sheet

pytestmark = pytest.mark.asyncio(loop_scope="session")


def sheets(n: int, prefix: str = "s") -> list[Sheet]:
    return [Sheet(f"{prefix}{i}", "station-1", f"img-{i}") for i in range(n)]


async def until(predicate, timeout: float = 60.0):
    async def loop():
        while True:
            value = await predicate()
            if value:
                return value
            await asyncio.sleep(0.2)
    return await asyncio.wait_for(loop(), timeout)


async def test_session_grades_everything_then_ends_and_refuses(controller: MarkingController):
    n = uuid4().hex
    await controller.start_session(n, sheets(5))
    outcomes = await controller.submit_burst(n, sheets(30, "b"))
    # A burst can hit the very moment the session idles and ends; anything accepted is graded.
    accepted = outcomes.count(ACCEPTED)
    assert set(outcomes) <= {ACCEPTED, SESSION_ENDED}
    status = await controller.wait_for_session_end(n, timedelta(seconds=60))
    assert status is FlowStatus.COMPLETED
    counts = await controller.get_session_counts(n)
    assert (counts.graded, counts.grading, counts.waiting, counts.is_open) == (5 + accepted, 0, 0, False)
    assert await controller.submit_sheet(n, Sheet("late", "st", "img")) == SESSION_ENDED
    grade = await controller.get_sheet_grade(n, "s0")
    assert grade.status == "graded"


async def test_at_most_ten_graded_at_once_and_queue_limit(controller: MarkingController, scoring):
    scoring.gate.clear()
    scoring.max_running = 0
    n = uuid4().hex
    try:
        await controller.start_session(n, sheets(2000))
        async def ten_running():
            c = await controller.get_session_counts(n)
            return c if c.grading == 10 and c.waiting == 1990 else None
        counts = await until(ten_running)
        assert counts.graded == 0 and counts.is_open
        outcomes = await controller.submit_burst(n, sheets(15, "x"))
        assert outcomes.count(ACCEPTED) == 10 and outcomes.count(SESSION_FULL) == 5
        counts = await controller.get_session_counts(n)
        assert (counts.grading, counts.waiting) == (10, 2000)
        await asyncio.sleep(1)
        assert scoring.max_running <= 10
    finally:
        scoring.gate.set()
    status = await controller.wait_for_session_end(n, timedelta(seconds=500))
    assert status is FlowStatus.COMPLETED
    counts = await controller.get_session_counts(n)
    assert counts.graded == 2010 and scoring.max_running <= 10
