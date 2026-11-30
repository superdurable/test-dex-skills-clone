"""Integration tests against a real `dexcli dev` (isolated ports) with stubbed services.

Start the server first:
  dexcli dev -dex-port 18801 -web-port 18802 -open=false -zd-data-dir /tmp/dex-test-data
Then: DEX_TEST_ADDRESS=127.0.0.1:18801 pytest
"""

import os
from collections.abc import AsyncIterator
from datetime import timedelta
from uuid import uuid4

import pytest
import pytest_asyncio
from dex import FlowStatus

from ambulance_dispatch.app import running_application
from ambulance_dispatch.controller import DispatchController
from ambulance_dispatch.services import Location, Services

ADDRESS = os.environ.get("DEX_TEST_ADDRESS", "127.0.0.1:18801")
WAIT = timedelta(seconds=60)


@pytest_asyncio.fixture(loop_scope="session")
async def env(tmp_path) -> AsyncIterator[tuple[DispatchController, Services]]:
    services = Services()
    async with running_application(ADDRESS, services, str(tmp_path)) as (client, flow):
        yield DispatchController(client, flow), services


def number() -> str:
    return uuid4().hex[:8]


@pytest.mark.asyncio(loop_scope="session")
async def test_first_location_wins_two_crews_dispatched_once(env) -> None:
    controller, services = env
    services.dispatch.timeouts_after_dispatch = 1  # times out after dispatching once
    incident = number()
    await controller.start_incident(incident, "1 Main Street")
    result = await controller.wait_until_finished(incident, WAIT)
    assert result.status is FlowStatus.COMPLETED

    view = await controller.read_state(incident)
    assert view.location_provider == "northwind"
    assert view.location is not None
    assert [c.station_id for c in view.dispatched_crews] == ["S1", "S2"]
    # Lookups of the other providers were ended; nothing stays open (billed).
    assert services.geocoding.open_requests == set()
    # Repeated dispatch attempts reach the service but never create a second dispatch.
    assert len(services.dispatch.calls) > 2
    assert sorted(services.dispatch.dispatched.values()) == ["crew-S1", "crew-S2"]
    # The other stations' requests were withdrawn.
    assert {"S3", "S4", "S5"} <= set(services.rostering.withdrawn)
    assert not {"S1", "S2"} & set(services.rostering.withdrawn)


@pytest.mark.asyncio(loop_scope="session")
async def test_failing_provider_is_given_up_others_still_count(env) -> None:
    controller, services = env
    services.geocoding.failing = {"northwind"}
    services.geocoding.delays.update(meridian=25.0, atlas=30.0)  # let northwind's retries run out first
    incident = number()
    await controller.start_incident(incident, "2 Side Road")
    await controller.wait_until_finished(incident, WAIT)
    view = await controller.read_state(incident)
    assert view.location_provider == "meridian"
    assert view.failed_providers == ["northwind"]
    assert len(view.dispatched_crews) == 2


@pytest.mark.asyncio(loop_scope="session")
async def test_all_providers_fail_dispatcher_supplies_location(env) -> None:
    controller, services = env
    services.geocoding.failing = {"northwind", "meridian", "atlas"}
    incident = number()
    await controller.start_incident(incident, "3 Unknown Lane")
    for _ in range(120):
        if (await controller.read_state(incident)).status == "awaiting manual location":
            break
        import asyncio
        await asyncio.sleep(1)
    assert await controller.provide_manual_location(incident, Location(1.0, 2.0, "3 Unknown Lane"))
    await controller.wait_until_finished(incident, WAIT)
    view = await controller.read_state(incident)
    assert view.location_provider == "dispatcher (manual)"
    assert len(view.dispatched_crews) == 2
