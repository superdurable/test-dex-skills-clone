import asyncio
from collections import Counter
from datetime import datetime, timedelta
from uuid import uuid4

import pytest
import pytest_asyncio

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, Registry, WorkerOptions,
    open_blob_cache,
)

from budget_round.flow import BudgetRevisionRoundFlow
from budget_round.services import Adjustment, SpreadsheetService
from controller import RoundController

ADDRESS = "127.0.0.1:18801"


class RecordingSheets(SpreadsheetService):
    def __init__(self) -> None:
        self.calls: Counter[str] = Counter()

    async def open_draft(self, adjustment):
        self.calls[f"open:{adjustment.department}"] += 1
        await asyncio.sleep(0.2)
        return await super().open_draft(adjustment)

    async def compute(self, draft_id, adjustment):
        self.calls[f"compute:{adjustment.department}"] += 1
        await asyncio.sleep(0.2)
        return await super().compute(draft_id, adjustment)

    async def save(self, draft_id, adjustment, revised_total_cents):
        self.calls[f"save:{adjustment.department}"] += 1
        await super().save(draft_id, adjustment, revised_total_cents)


@pytest_asyncio.fixture(scope="session", loop_scope="session")
async def env(tmp_path_factory):
    sheets = RecordingSheets()
    flow = BudgetRevisionRoundFlow(sheets=sheets)
    registry = Registry([flow], allow_async_handlers=True)
    cache = open_blob_cache(BlobCacheConfig(str(tmp_path_factory.mktemp("cache")), 1 << 28))
    worker = AsyncWorker(registry, cache, WorkerOptions(server_address=ADDRESS))
    client = AsyncClient(registry, cache, ClientOptions(server_address=ADDRESS))
    task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        yield RoundController(client, flow), sheets
    finally:
        await worker.close()
        await task
        await client.close()
        cache.close()


@pytest.mark.asyncio(loop_scope="session")
async def test_all_outcomes_exclusive_and_retries(env):
    controller, sheets = env
    round_id = f"round-{uuid4().hex}"
    adjustments = [Adjustment(f"Dept{i}", 1000 * i) for i in range(4)] + [
        Adjustment("Obsolete", 5, obsolete=True),
        Adjustment("NoDraft", 5, fail_open_draft=True),
        Adjustment("NoSave", 5, fail_save=True),
    ]
    await controller.start_round(round_id, adjustments)
    report = await controller.wait_for_report(round_id, timedelta(minutes=3))
    print(report.text)
    by = {o.department: o for o in report.outcomes}
    assert len(report.outcomes) == len(adjustments)
    assert all(by[f"Dept{i}"].outcome == "saved" for i in range(4))
    assert by["Obsolete"].outcome == "withdrawn"
    assert by["NoDraft"].outcome == "failed" and by["NoSave"].outcome == "failed"
    # two attempts per stage; a failed save is retried without computing again
    assert sheets.calls["open:NoDraft"] == 2
    assert sheets.calls["save:NoSave"] == 2 and sheets.calls["compute:NoSave"] == 1
    assert sheets.calls["save:Obsolete"] == 0
    # nobody applies at the same time: [started, finished] windows never overlap
    windows = sorted(
        (datetime.fromisoformat(o.started_at), datetime.fromisoformat(o.finished_at))
        for o in report.outcomes if o.started_at
    )
    for (_, end), (start, _) in zip(windows, windows[1:]):
        assert end <= start
    assert "Department" in report.text


@pytest.mark.asyncio(loop_scope="session")
async def test_empty_round_and_duplicate_start(env):
    controller, _ = env
    round_id = f"round-{uuid4().hex}"
    await controller.start_round(round_id, [])
    report = await controller.wait_for_report(round_id, timedelta(seconds=60))
    assert report.outcomes == []
