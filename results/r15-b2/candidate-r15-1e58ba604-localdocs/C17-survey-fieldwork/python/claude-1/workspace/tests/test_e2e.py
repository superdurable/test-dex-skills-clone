"""End-to-end against a real dexcli dev (DEX_SERVER_ADDRESS) and the provided panel service."""
import asyncio, os, uuid
import httpx, pytest, pytest_asyncio

from controller import Controller
from fieldwork_app.wiring import running_app

pytestmark = pytest.mark.asyncio(loop_scope="session")
BASE = os.environ["DEX_TEST_SERVICES_URL"]


@pytest_asyncio.fixture(scope="session", loop_scope="session")
async def ctl(tmp_path_factory):
    async with running_app(cache_dir=str(tmp_path_factory.mktemp("blob"))) as deps:
        yield Controller(deps)


def uid(p): return f"{p}{uuid.uuid4().hex[:8]}"


async def test_full_study_with_failure(ctl):
    n = uid("F")
    httpx.post(f"{BASE}/_control/faults", json={"service": "panel", "endpoint": "start_fieldwork",
               "mode": "fieldwork_fails", "count": 1, "match": {"panel_id": "bad"}})
    await ctl.start_study(n, "Q1", "full", ["a", "bad"])
    rep = await ctl.wait_for_study(n, 120)
    print(rep)
    st = {p["panel_id"]: p for p in rep["panels"]}
    assert st["bad"]["status"] == "failed" and st["a"]["status"] == "completed"


async def test_quick_study_stops_rest(ctl):
    n = uid("Q")
    await ctl.start_study(n, "Q1", "quick", ["a", "b", "c", "d", "e"])
    rep = await ctl.wait_for_study(n, 180)
    print(rep)
    assert len(rep["panels"]) + len(rep["stopped_fieldwork_numbers"]) == 5
    assert len(rep["panels"]) >= 3


async def test_fieldwork_stop_and_retry(ctl):
    n = uid("FW-direct-")
    await ctl.start_fieldwork(n, "x", "Q")
    print(await ctl.stop_fieldwork(n))
    await asyncio.sleep(15)
    print(await ctl.get_fieldwork(n))
