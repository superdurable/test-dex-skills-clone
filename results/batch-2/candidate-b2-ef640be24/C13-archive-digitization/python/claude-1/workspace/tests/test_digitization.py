"""Integration tests against a real local Dex Server (default 127.0.0.1:18801).

    dexcli dev --open=false --dex-port 18801 --web-port 18802 --durability process-crash-safe
"""

import os
import threading
import time
from datetime import timedelta
from uuid import uuid4

import pytest
from dex import (
    AttributeMatch, FlowStatus, StepExecutionId, TimerId, WaitForAttributeOptions,
)

from archive.app import running_controller
from archive.flow import COLOR, OCR, DigitizationFlow
from archive.services import BoxRequest, ServiceResult

SERVER = os.environ.get("DEX_SERVER", "127.0.0.1:18801")
WAIT = timedelta(seconds=60)


class RecordingService:
    """Fixed result; records every call and never deduplicates."""

    def __init__(self) -> None:
        self.calls: list[int] = []
        self.gate: threading.Event | None = None
        self.started = threading.Event()

    def __call__(self, request: BoxRequest) -> ServiceResult:
        self.calls.append(request.box_index)
        self.started.set()
        if self.gate is not None:
            assert self.gate.wait(30)
        return ServiceResult(True, "ok")


def new_collection() -> str:
    return f"c-{uuid4().hex[:10]}"


def wait_boxes(controller, collection: str, kind: str, count: int) -> None:
    state = DigitizationFlow.kinds[kind]
    controller.client.wait_for_attribute_match(
        f"digitization-{collection}", state.boxes_done,
        AttributeMatch.greater_than_or_equal(count),
        WaitForAttributeOptions(request_timeout=WAIT),
    )


def skip_pause(controller, collection: str, kind: str, next_box: int) -> None:
    """Skip the business 1-minute pause before box `next_box` (never shorten it)."""
    step = "OcrBoxes" if kind == OCR else "ColorBoxes"
    deadline = time.monotonic() + 30
    while True:
        try:
            controller.client.skip_timer(
                f"digitization-{collection}",
                StepExecutionId(step, next_box + 1),
                TimerId(condition_index=0),
            )
            return
        except Exception:
            if time.monotonic() > deadline:
                raise
            time.sleep(0.2)


def test_both_kinds_process_every_box_once_and_complete() -> None:
    ocr, color = RecordingService(), RecordingService()
    collection = new_collection()
    with running_controller(SERVER, f"/tmp/arch-cache-{collection}", ocr, color) as c:
        c.start_digitization(collection, 3)
        for box in (1, 2):
            for kind in (OCR, COLOR):
                wait_boxes(c, collection, kind, box)
                skip_pause(c, collection, kind, box)
        result = c.wait_until_finished(collection, WAIT)
        status = c.get_status(collection)
    assert ocr.calls == [0, 1, 2] and color.calls == [0, 1, 2]
    assert result is FlowStatus.COMPLETED
    for kind in (OCR, COLOR):
        assert (status[kind].boxes_done, status[kind].state, status[kind].stopped_early) == (3, "COMPLETED", False)


def test_stop_during_a_box_finishes_it_and_starts_no_other() -> None:
    ocr, color = RecordingService(), RecordingService()
    ocr.gate = threading.Event()
    collection = new_collection()
    with running_controller(SERVER, f"/tmp/arch-cache-{collection}", ocr, color) as c:
        c.start_digitization(collection, 50)
        assert ocr.started.wait(30)  # OCR is inside box 0
        wait_boxes(c, collection, COLOR, 1)  # color is in its pause
        c.stop_digitization(collection)
        ocr.gate.set()  # the box in flight may finish
        c.wait_until_finished(collection, WAIT)
        status = c.get_status(collection)
    assert ocr.calls == [0] and color.calls == [0]
    for kind in (OCR, COLOR):
        assert status[kind].boxes_done == 1 and status[kind].stopped_early
    # skipping is not needed: stopping also ended the pause


def test_one_kind_can_stop_while_the_other_continues() -> None:
    ocr, color = RecordingService(), RecordingService()
    collection = new_collection()
    with running_controller(SERVER, f"/tmp/arch-cache-{collection}", ocr, color) as c:
        c.start_digitization(collection, 2)
        wait_boxes(c, collection, OCR, 1)
        c.stop_digitization(collection, (OCR,))
        wait_boxes(c, collection, COLOR, 1)
        skip_pause(c, collection, COLOR, 1)
        c.wait_until_finished(collection, WAIT)
        status = c.get_status(collection)
    assert status[OCR].stopped_early and status[OCR].boxes_done == 1
    assert not status[COLOR].stopped_early and status[COLOR].boxes_done == 2


def test_server_restart_never_reprocesses_a_finished_box() -> None:
    ocr, color = RecordingService(), RecordingService()
    collection = new_collection()
    cache = f"/tmp/arch-cache-{collection}"
    with running_controller(SERVER, cache, ocr, color) as c:
        c.start_digitization(collection, 3)
        wait_boxes(c, collection, OCR, 1)
        wait_boxes(c, collection, COLOR, 1)
    # the whole application (worker and client) is gone; start a new one
    with running_controller(SERVER, cache, ocr, color) as c:
        for box in (1, 2):
            for kind in (OCR, COLOR):
                wait_boxes(c, collection, kind, box)
                skip_pause(c, collection, kind, box)
        c.wait_until_finished(collection, WAIT)
    assert ocr.calls == [0, 1, 2] and color.calls == [0, 1, 2]


def test_empty_collection_and_invalid_size() -> None:
    collection = new_collection()
    with running_controller(SERVER, f"/tmp/arch-cache-{collection}") as c:
        c.start_digitization(collection, 0)
        assert c.wait_until_finished(collection, WAIT) is FlowStatus.COMPLETED
        assert c.get_status(collection)[OCR].state == "COMPLETED"
        bad = new_collection()
        c.start_digitization(bad, 2001)
        c.wait_until_finished(bad, WAIT)
        assert c.client.describe_flow(f"digitization-{bad}").status is FlowStatus.FAILED
