"""Digitization of one collection: an OCR lane and a color-correction lane.

Both lanes start together and walk the boxes in order, one Step execution per
box. A lane pauses 60 seconds (durable Timer) between two boxes, races that
pause against a stop message, and never interrupts a box it is working on.
"""
from __future__ import annotations

import asyncio
import os
from dataclasses import dataclass
from datetime import timedelta

import httpx

from dex import (
    AsyncContext, Attribute, Channel, Context, Flow, PersistenceSchema,
    RetryPolicy, RPCResult, Step, StepDecision, StepList, StepMovement,
    StepOptions, Timer, Wait, go_to, go_to_many, graceful_complete, rpc,
)

PAUSE = timedelta(seconds=60)  # required pause between two boxes, per service
BOX_TIMEOUT = timedelta(minutes=45)  # documented max is 20 minutes


@dataclass(frozen=True)
class DigitizationRequest:
    collection_id: str
    box_count: int


@dataclass(frozen=True)
class LaneInput:
    collection_id: str
    box_count: int
    box_number: int  # 0-based index of the box this execution processes


@dataclass(frozen=True)
class StopRequest:
    kind: str = "all"  # "all", "ocr" or "color"


@dataclass(frozen=True)
class StopResult:
    stop_requested: bool


BOX_COUNT = Attribute("box-count", int)
OCR_DONE = Attribute("ocr-boxes-done", int)
COLOR_DONE = Attribute("color-boxes-done", int)
# lane states: running | finished | stopped_early | failed
OCR_STATE = Attribute("ocr-state", str)
COLOR_STATE = Attribute("color-state", str)
OCR_STOP = Channel("ocr-stop", bool)
COLOR_STOP = Channel("color-stop", bool)


def _services_url() -> str:
    return os.environ["DEX_TEST_SERVICES_URL"].rstrip("/")


async def _process_box(context: AsyncContext, path: str, kind: str, input: LaneInput) -> None:
    """Call one service for one box; heartbeat while the (long) call runs.

    The reference is stable across retries, crashes and restarts, so the
    service ignores a repeat of a box it already has.
    """
    reference = f"{context.flow_id}:{kind}:{input.box_number}"
    body = {
        "reference": reference,
        "collection_id": input.collection_id,
        "box_number": input.box_number,
    }
    async with httpx.AsyncClient(
        base_url=_services_url(), timeout=BOX_TIMEOUT.total_seconds()
    ) as http:
        call = asyncio.create_task(http.post(path, json=body))
        try:
            beats = 0
            while not call.done():
                await asyncio.wait({call}, timeout=20)
                beats += 1
                if not call.done():
                    await context.heartbeat(beats)
            call.result().raise_for_status()
        finally:
            if not call.done():
                call.cancel()


def _stop_seen(context: Context, input: LaneInput, stop: Channel[bool]) -> bool:
    if input.box_number >= input.box_count or context.has_timer_fired():
        return False
    return len(stop.results(context)) > 0


LANE_OPTIONS = StepOptions(
    execute_method_timeout=BOX_TIMEOUT,
    heartbeat_timeout=timedelta(minutes=2),
    # Backoff of at least a minute keeps the per-customer pause after a failure.
    execute_retry=RetryPolicy(
        initial_interval=PAUSE, backoff_coefficient=2.0,
        maximum_interval=timedelta(minutes=10), total_duration=timedelta(hours=6),
    ),
)


# dex:group group-id:ocr group-label:"OCR"
# dex:explanation text:"Mark the OCR lane failed after its retries ran out."
class OcrLaneFailed(Step[LaneInput]):
    def execute(self, context: Context, input: LaneInput) -> StepDecision:
        OCR_STATE.set(context, "failed")
        return graceful_complete(None)


# dex:group group-id:color group-label:"Color correction"
# dex:explanation text:"Mark the color lane failed after its retries ran out."
class ColorLaneFailed(Step[LaneInput]):
    def execute(self, context: Context, input: LaneInput) -> StepDecision:
        COLOR_STATE.set(context, "failed")
        return graceful_complete(None)


# dex:group group-id:ocr group-label:"OCR"
# dex:explanation text:"Recognize the text of one box, then move to the next box."
class OcrBox(Step[LaneInput]):
    def get_step_options(self) -> StepOptions:
        return LANE_OPTIONS.on_execute_failure_proceed_to(OcrLaneFailed)

    def wait_for(self, context: Context, input: LaneInput) -> Wait:
        if input.box_number >= input.box_count:
            return Wait.skip_immediately()
        if input.box_number == 0:
            return Wait.until(OCR_STOP.at_most(1))
        return Wait.any_of(Timer.by_duration(PAUSE), OCR_STOP.for_one())

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: LaneInput
    ) -> StepDecision:
        if _stop_seen(context, input, OCR_STOP):
            OCR_STATE.set(context, "stopped_early")
            return graceful_complete(None)
        if input.box_number >= input.box_count:
            OCR_STATE.set(context, "finished")
            return graceful_complete(None)
        await _process_box(context, "/ocr/boxes", "ocr", input)
        OCR_DONE.set(context, input.box_number + 1)
        return go_to(OcrBox, LaneInput(input.collection_id, input.box_count, input.box_number + 1))


# dex:group group-id:color group-label:"Color correction"
# dex:explanation text:"Clean up the images of one box, then move to the next box."
class ColorBox(Step[LaneInput]):
    def get_step_options(self) -> StepOptions:
        return LANE_OPTIONS.on_execute_failure_proceed_to(ColorLaneFailed)

    def wait_for(self, context: Context, input: LaneInput) -> Wait:
        if input.box_number >= input.box_count:
            return Wait.skip_immediately()
        if input.box_number == 0:
            return Wait.until(COLOR_STOP.at_most(1))
        return Wait.any_of(Timer.by_duration(PAUSE), COLOR_STOP.for_one())

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: LaneInput
    ) -> StepDecision:
        if _stop_seen(context, input, COLOR_STOP):
            COLOR_STATE.set(context, "stopped_early")
            return graceful_complete(None)
        if input.box_number >= input.box_count:
            COLOR_STATE.set(context, "finished")
            return graceful_complete(None)
        await _process_box(context, "/color-correction/boxes", "color", input)
        COLOR_DONE.set(context, input.box_number + 1)
        return go_to(ColorBox, LaneInput(input.collection_id, input.box_count, input.box_number + 1))


# dex:group group-id:start group-label:"Start"
# dex:explanation text:"Start the OCR lane and the color-correction lane in parallel."
class StartLanes(Step[DigitizationRequest]):
    def execute(self, context: Context, input: DigitizationRequest) -> StepDecision:
        BOX_COUNT.set(context, input.box_count)
        OCR_STATE.set(context, "running")
        COLOR_STATE.set(context, "running")
        lane = LaneInput(input.collection_id, input.box_count, 0)
        return go_to_many(StepMovement.of(OcrBox, lane), StepMovement.of(ColorBox, lane))


class DigitizationFlow(Flow[DigitizationRequest]):
    def __init__(self) -> None:
        self.start_lanes = StartLanes()
        self.ocr_box = OcrBox()
        self.color_box = ColorBox()
        self.ocr_failed = OcrLaneFailed()
        self.color_failed = ColorLaneFailed()

    def get_steps(self) -> StepList[DigitizationRequest]:
        return StepList.start_step(self.start_lanes).other_steps(
            self.ocr_box, self.color_box, self.ocr_failed, self.color_failed
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            BOX_COUNT, OCR_DONE, COLOR_DONE, OCR_STATE, COLOR_STATE,
            OCR_STOP, COLOR_STOP,
        )

    @rpc(timeout=timedelta(seconds=10))
    def stop_digitization(self, context: Context, request: StopRequest) -> RPCResult[StopResult]:
        """Stop one kind (or both): no new box starts; the current box finishes."""
        if request.kind in ("all", "ocr") and OCR_STATE.get(context) == "running":
            OCR_STOP.publish(context, True)
        if request.kind in ("all", "color") and COLOR_STATE.get(context) == "running":
            COLOR_STOP.publish(context, True)
        return RPCResult(StopResult(True))
