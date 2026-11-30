import os
import threading
from collections.abc import AsyncIterator

import pytest
import pytest_asyncio

from marking.app import run_application
from marking.controller import MarkingController
from marking.models import Sheet, SheetGrade
from marking.services import ScoringService

SERVER = os.environ.get("DEX_SERVER", "127.0.0.1:47711")


class GatedScoring(ScoringService):
    """Fixed result; optionally blocks until released so tests can observe concurrency."""

    def __init__(self) -> None:
        self.gate = threading.Event()
        self.gate.set()
        self.lock = threading.Lock()
        self.running = 0
        self.max_running = 0

    def score_sheet(self, sheet: Sheet) -> SheetGrade:
        with self.lock:
            self.running += 1
            self.max_running = max(self.max_running, self.running)
        try:
            self.gate.wait(120)
            return super().score_sheet(sheet)
        finally:
            with self.lock:
                self.running -= 1


@pytest.fixture(scope="session")
def scoring() -> GatedScoring:
    return GatedScoring()


@pytest_asyncio.fixture(scope="session", loop_scope="session")
async def controller(scoring: GatedScoring, tmp_path_factory: pytest.TempPathFactory) -> AsyncIterator[MarkingController]:
    async with run_application(SERVER, str(tmp_path_factory.mktemp("blob")), scoring) as app:
        yield MarkingController(app)
