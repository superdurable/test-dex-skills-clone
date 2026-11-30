"""Integration tests against a real local Dex Server (dexcli dev) with fake services.

Start the server first:  dexcli dev -dex-port 18801 -web-port 18802 -open=false
"""

import asyncio
import os
from collections.abc import AsyncIterator
from datetime import timedelta
from uuid import uuid4

import pytest
import pytest_asyncio
from dex import AsyncClient, AsyncWorker, ClientOptions, FlowStatus, WorkerOptions

from budget_revision.app import build_flow, build_registry, open_cache
from budget_revision.budget_revision_flow import Adjustment
from budget_revision.controller import RevisionController
from budget_revision.fake_services import FakeApprovalService, FakeSpreadsheetService

SERVER = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:18801")
WAIT = timedelta(seconds=60)

APPROVALS = FakeApprovalService(delay_seconds=0.05)
SHEETS = FakeSpreadsheetService(delay_seconds=0.05)


@pytest_asyncio.fixture(scope="session", loop_scope="session")
async def controller(tmp_path_factory: pytest.TempPathFactory) -> AsyncIterator[RevisionController]:
    flow = build_flow(APPROVALS, SHEETS)
    registry = build_registry(flow)
    cache = open_cache(str(tmp_path_factory.mktemp("blob")))
    worker = AsyncWorker(registry, cache, WorkerOptions(server_address=SERVER))
    client = AsyncClient(registry, cache, ClientOptions(server_address=SERVER))
    task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        yield RevisionController(client, flow)
    finally:
        await worker.close()
        await task
        await client.close()
        cache.close()


@pytest.mark.asyncio(loop_scope="session")
async def test_mixed_round_serializes_applies_and_isolates_failures(controller: RevisionController) -> None:
    SHEETS.events.clear()
    SHEETS.saved.clear()
    round_id = f"round-{uuid4().hex}"
    names = ["Sales", "HR", "Ops", "IT", "Legal", "Ops2", "Sales2"]
    adjustments = [
        Adjustment("Sales", 5000),
        Adjustment("HR", 100, fail_open_draft=True),
        Adjustment("Ops", 200, obsolete=True),
        Adjustment("IT", 300, fail_save=True),
        Adjustment("Legal", 400),
        Adjustment("Ops2", 600),
        Adjustment("Sales2", 700),
    ]
    await controller.start_round(round_id, adjustments)
    result = await controller.wait_for_report(round_id, WAIT)
    assert result.status is FlowStatus.COMPLETED

    state = await controller.read_state(round_id)
    assert state.status == "completed"
    outcomes = {o.department: o for o in state.outcomes}
    assert [o.department for o in state.outcomes] == names
    assert {d: outcomes[d].outcome for d in names} == {
        "Sales": "saved", "HR": "failed", "Ops": "withdrawn", "IT": "failed",
        "Legal": "saved", "Ops2": "saved", "Sales2": "saved",
    }
    for entry in state.outcomes:
        assert entry.started_at and entry.finished_at
    for name in names:
        assert name in state.report
    assert "4 saved, 2 failed, 1 withdrawn" in state.report

    events = SHEETS.events
    count = lambda op, dept: sum(1 for e in events if e[0] == op and e[1] == dept)
    assert count("open_draft", "HR") == 2 and count("compute", "HR") == 0
    assert count("compute", "IT") == 1 and count("save", "IT") == 2  # save retried, not recomputed
    assert count("save", "Ops") == 0
    assert sorted(SHEETS.saved) == ["Legal", "Ops2", "Sales", "Sales2"]

    # No two adjustments between opening a draft and finishing it at the same time.
    spans = sorted(
        (min(i for i, e in enumerate(events) if e[1] == d), max(i for i, e in enumerate(events) if e[1] == d))
        for d in names
    )
    for (_, end), (start, _) in zip(spans, spans[1:]):
        assert end < start


@pytest.mark.asyncio(loop_scope="session")
async def test_empty_round_ends_with_report(controller: RevisionController) -> None:
    round_id = f"round-{uuid4().hex}"
    await controller.start_round(round_id, [])
    result = await controller.wait_for_report(round_id, WAIT)
    assert result.status is FlowStatus.COMPLETED
    assert "Total 0" in (await controller.read_state(round_id)).report
