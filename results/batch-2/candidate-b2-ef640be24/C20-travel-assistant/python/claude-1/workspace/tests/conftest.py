import asyncio
import os
from collections.abc import AsyncIterator
from uuid import uuid4

import pytest
import pytest_asyncio

from travel_assistant.app import Application, run_worker
from travel_assistant.controller import TravelController
from travel_assistant.services import FakeServices

SERVER = os.environ.get("DEX_SERVER", "127.0.0.1:18801")


@pytest_asyncio.fixture(scope="session", loop_scope="session")
async def app(tmp_path_factory: pytest.TempPathFactory) -> AsyncIterator[Application]:
    async with run_worker(SERVER, str(tmp_path_factory.mktemp("cache")), FakeServices()) as application:
        yield application


@pytest_asyncio.fixture(loop_scope="session")
async def ctl(app: Application) -> TravelController:
    s = app.services
    s.model_delay = s.tool_delay = 0.0
    s.timeouts_after_booking = 0
    s.on_model_chunk = s.on_write_started = None
    return TravelController(app.client, app.flow)


@pytest.fixture
def emp() -> str:
    return f"emp-{uuid4().hex[:10]}"


async def until(predicate, timeout: float = 20.0, what: str = "condition"):
    """Bounded polling on the committed read model (never a fixed sleep)."""
    loop = asyncio.get_running_loop()
    end = loop.time() + timeout
    while True:
        value = await predicate()
        if value:
            return value
        if loop.time() > end:
            raise AssertionError(f"timed out waiting for {what}")
        await asyncio.sleep(0.1)
