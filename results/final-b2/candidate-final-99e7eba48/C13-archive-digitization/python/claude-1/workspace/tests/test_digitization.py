"""Real-server tests. Needs `dexcli` on PATH; starts an isolated `dexcli dev`."""
import asyncio
import socket
import subprocess
import time
from datetime import timedelta
from uuid import uuid4

import pytest
import pytest_asyncio
from dex import AttributeMatch, StepExecutionId, TimerId, WaitForAttributeOptions

from archive.controller import run
from archive.flow import (
    COLOR_BOXES_DONE, OCR_BOXES_DONE, DigitizationRequest, LaneStatus, StopResult,
)
from archive.services import BoxServiceResult

ADDRESS = "127.0.0.1:18801"
WAIT = timedelta(seconds=60)
ocr_calls: list[str] = []      # recording fakes never deduplicate
color_calls: list[str] = []


async def fake_ocr(box_ref, key):
    ocr_calls.append(box_ref)
    return BoxServiceResult(box_ref, 1)


async def fake_color(box_ref, key):
    color_calls.append(box_ref)
    return BoxServiceResult(box_ref, 1)


@pytest.fixture(scope="session")
def dex_server(tmp_path_factory):
    proc = subprocess.Popen(
        ["dexcli", "dev", "-dex-port", "18801", "-web-port", "18802", "-open=false",
         "-durability", "process-crash-safe",
         "-zd-data-dir", str(tmp_path_factory.mktemp("zd"))],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    deadline = time.monotonic() + 90
    while True:
        assert proc.poll() is None, "dexcli dev exited"
        try:
            socket.create_connection(("127.0.0.1", 18801), timeout=1).close()
            break
        except OSError:
            assert time.monotonic() < deadline, "dexcli dev did not start"
            time.sleep(0.5)
    yield
    proc.terminate()
    proc.wait(timeout=30)


@pytest_asyncio.fixture(scope="session", loop_scope="session")
async def controller(dex_server, tmp_path_factory):
    ctl, close = await run(ADDRESS, str(tmp_path_factory.mktemp("blob")), fake_ocr, fake_color)
    yield ctl
    await close()


async def _wait_done(ctl, flow_id, attr, n):
    await ctl.client.wait_for_attribute_match(
        flow_id, attr, AttributeMatch.greater_than(n - 1),
        WaitForAttributeOptions(request_timeout=WAIT))


async def _skip_pause(ctl, flow_id, step_type, number):
    deadline = time.monotonic() + 30
    while True:
        try:
            await ctl.client.skip_timer(
                flow_id, StepExecutionId(step_type, number), TimerId(condition_index=0))
            return
        except Exception:  # the Step may not be waiting yet
            if time.monotonic() > deadline:
                raise
            await asyncio.sleep(0.2)


@pytest.mark.asyncio(loop_scope="session")
async def test_stop_finishes_current_box_and_starts_no_more(controller):
    cid = f"stop-{uuid4().hex}"
    flow_id = await controller.start_digitization(DigitizationRequest(cid, "c1", 3))
    await _wait_done(controller, flow_id, OCR_BOXES_DONE, 1)
    await _wait_done(controller, flow_id, COLOR_BOXES_DONE, 1)
    stop = await controller.stop_digitization(cid)
    assert stop is not None
    await controller.wait_until_finished(cid, WAIT)
    state = await controller.get_state(cid)
    for lane in (state.ocr, state.color_correction):
        assert (lane.boxes_done, lane.status, lane.stopped_early) == (1, LaneStatus.STOPPED_EARLY, True)
    assert sum(r.startswith(cid) for r in ocr_calls) == 1
    assert sum(r.startswith(cid) for r in color_calls) == 1
    assert await controller.stop_digitization(cid) in (None, StopResult(False, False))  # late stop is a no-op


@pytest.mark.asyncio(loop_scope="session")
async def test_all_boxes_complete_once_each_and_start_is_idempotent(controller):
    cid = f"full-{uuid4().hex}"
    request = DigitizationRequest(cid, "c2", 3)
    flow_id = await controller.start_digitization(request)
    assert await controller.start_digitization(request) == flow_id  # retry: same run
    for n in (1, 2):
        await _wait_done(controller, flow_id, OCR_BOXES_DONE, n)
        await _wait_done(controller, flow_id, COLOR_BOXES_DONE, n)
        await _skip_pause(controller, flow_id, "PauseBeforeNextOcrBox", n)
        await _skip_pause(controller, flow_id, "PauseBeforeNextColorBox", n)
    await controller.wait_until_finished(cid, WAIT)
    state = await controller.get_state(cid)
    for lane in (state.ocr, state.color_correction):
        assert (lane.boxes_done, lane.status, lane.stopped_early) == (3, LaneStatus.COMPLETED, False)
    assert [r for r in ocr_calls if r.startswith(cid)] == [f"{cid}/box-000{i}" for i in (1, 2, 3)]
    assert sum(r.startswith(cid) for r in color_calls) == 3
