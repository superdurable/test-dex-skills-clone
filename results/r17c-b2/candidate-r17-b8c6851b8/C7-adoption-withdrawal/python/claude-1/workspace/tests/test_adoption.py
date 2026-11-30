import os
import socket
import subprocess
import tempfile
import time
from uuid import uuid4

import httpx
import pytest
import pytest_asyncio

os.environ.setdefault("ADOPTION_POLL_SECONDS", "1")

from adoption.app import run_worker  # noqa: E402
from adoption.controller import AdoptionController  # noqa: E402


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@pytest_asyncio.fixture(scope="session", loop_scope="session")
async def ctl():
    port = free_port()
    state = tempfile.mkdtemp()
    proc = subprocess.Popen(
        ["dexcli", "dev", "-dex-port", str(port), "-web-port", str(free_port()),
         "-zd-data-dir", state], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        time.sleep(8)
        async with run_worker(f"127.0.0.1:{port}", tempfile.mkdtemp()) as app:
            yield AdoptionController(app.client, app.visit_flow, app.application_flow)
    finally:
        proc.terminate()
        proc.wait(20)


def fault(mode, **match):
    httpx.post(os.environ["DEX_TEST_SERVICES_URL"] + "/_control/faults",
               json={"service": "visits", "endpoint": "book_visit", "mode": mode,
                     "count": 1, "match": match}).raise_for_status()


def new(p):
    return f"{p}-{uuid4().hex[:8]}"


async def test_pass_then_approve(ctl):
    n = new("A")
    await ctl.start_application(n, "Ada", "Rex")
    s = await ctl.wait_for_status(n, {"awaiting_decision", "declined"}, 90)
    if s.status == "declined":  # the service chose "fail": the application is declined
        assert s.visit_outcome == "fail"
        return
    assert s.visit_outcome == "pass"
    assert (await ctl.decide(n, True, "Sam")).accepted
    assert (await ctl.get_state(n)).status == "approved"
    out = await ctl.withdraw(n)
    assert not out.accepted and out.status == "approved"


async def test_failed_visit_declines(ctl):
    n = new("B")
    fault("visit_fails", visit_number=f"HV-{n}")
    await ctl.start_application(n, "Bob", "Tom")
    s = await ctl.wait_for_status(n, {"declined"}, 60)
    assert s.status == "declined" and s.visit_outcome == "fail"


async def test_withdraw_during_visit(ctl):
    n = new("C")
    await ctl.start_application(n, "Cy", "Kit")
    out = await ctl.withdraw(n, "moved")
    assert out.accepted
    import asyncio
    await asyncio.sleep(3)
    s = await ctl.get_state(n)
    assert s.status == "withdrawn" and s.stopped_visit_number == f"HV-{n}"
    v = httpx.get(os.environ["DEX_TEST_SERVICES_URL"] + f"/visits/home-visits/HV-{n}").json()
    assert v["status"] in ("cancelled", "pass", "fail")  # never left scheduled
    assert (await ctl.get_visit(f"HV-{n}")).flow_status != "running"


async def test_withdraw_after_pass_before_decision(ctl):
    n = new("D")
    await ctl.start_application(n, "Di", "Mo")
    s = await ctl.wait_for_status(n, {"awaiting_decision", "declined"}, 90)
    if s.status == "declined":
        return
    assert (await ctl.withdraw(n)).accepted
    s = await ctl.get_state(n)
    assert s.status == "withdrawn" and s.stopped_visit_number == ""
    assert not (await ctl.decide(n, True)).accepted
