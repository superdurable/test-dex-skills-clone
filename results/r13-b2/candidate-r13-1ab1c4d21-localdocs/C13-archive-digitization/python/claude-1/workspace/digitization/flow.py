"""Digitization of one collection: an OCR lane and a color-correction lane.

Both lanes start together and never wait for each other. Each lane is a loop of
one Step execution per box. The box counter lives in an Attribute that is
committed together with the move to the next box, so a finished box is never
processed again, whatever restarts.
"""
import json
import os
import urllib.request
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    Attribute, Channel, Context, Flow, PersistenceSchema, RPCResult, RetryPolicy,
    Step, StepDecision, StepList, StepMovement, StepOptions, Timer, Wait,
    dead_end, go_to, go_to_many, graceful_complete, rpc,
)

PAUSE_BETWEEN_BOXES = timedelta(minutes=1)
MAX_BOXES = 2000

# State values per lane.
RUNNING, COMPLETED, STOPPED, FAILED = "running", "completed", "stopped", "failed"


@dataclass(frozen=True)
class DigitizationRequest:
    collection_id: str
    box_count: int


@dataclass(frozen=True)
class BoxInput:
    collection_id: str
    box_number: int  # 1-based
    box_count: int


TOTAL_BOXES = Attribute("total-boxes", int)
STOP_REQUESTED = Attribute("stop-requested", bool)
OCR_DONE = Attribute("ocr-boxes-done", int)
CC_DONE = Attribute("color-boxes-done", int)
OCR_STATE = Attribute("ocr-state", str)
CC_STATE = Attribute("color-state", str)
OCR_FAILURE = Attribute("ocr-failure", str)
CC_FAILURE = Attribute("color-failure", str)
OCR_STOP = Channel("ocr-stop", bool)
CC_STOP = Channel("color-stop", bool)


def call_service(path: str, kind: str, box: BoxInput) -> dict:
    """POST one box. The reference is stable per collection, kind and box, so any
    repeat (retry, overlapping attempt, restart) is ignored by the service."""
    base = os.environ["DEX_TEST_SERVICES_URL"].rstrip("/")
    body = json.dumps({
        "reference": f"{kind}-{box.collection_id}-{box.box_number}",
        "collection_id": box.collection_id,
        "box_number": box.box_number,
    }).encode()
    req = urllib.request.Request(
        base + path, data=body, headers={"Content-Type": "application/json"}, method="POST")
    # Boxes take up to 20 minutes (documented); allow 45.
    with urllib.request.urlopen(req, timeout=45 * 60) as resp:
        return json.loads(resp.read())


# dex:group group-id:setup group-label:"Setup"
# dex:explanation text:"Start the OCR lane and the color correction lane together."
class BeginDigitization(Step[DigitizationRequest]):
    def execute(self, context: Context, input: DigitizationRequest) -> StepDecision:
        TOTAL_BOXES.set(context, input.box_count)
        OCR_DONE.set(context, 0)
        CC_DONE.set(context, 0)
        if input.box_count < 1:
            OCR_STATE.set(context, COMPLETED)
            CC_STATE.set(context, COMPLETED)
            return graceful_complete("nothing to digitize")
        OCR_STATE.set(context, RUNNING)
        CC_STATE.set(context, RUNNING)
        first = BoxInput(input.collection_id, 1, input.box_count)
        return go_to_many(StepMovement.of(OcrBox, first), StepMovement.of(ColorBox, first))


# dex:group group-id:ocr group-label:"Text recognition"
# dex:explanation text:"Recognize the text of one box, then move to the next box."
class OcrBox(Step[BoxInput]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=60),
            heartbeat_timeout=timedelta(minutes=60),
            execute_retry=RetryPolicy(total_duration=timedelta(days=7)),
        ).on_execute_failure_proceed_to(OcrFailed)

    def wait_for(self, context: Context, input: BoxInput) -> Wait:
        if input.box_number == 1 or STOP_REQUESTED.get(context):
            return Wait.skip_immediately()
        # The 1-minute pause between boxes; a stop request ends it early.
        return Wait.any_of(Timer.by_duration(PAUSE_BETWEEN_BOXES), OCR_STOP.for_one())

    def execute(self, context: Context, input: BoxInput) -> StepDecision:
        if STOP_REQUESTED.get(context):
            OCR_STATE.set(context, STOPPED)
            return graceful_complete("ocr stopped")
        call_service("/ocr/boxes", "ocr", input)
        OCR_DONE.set(context, input.box_number)
        if input.box_number >= input.box_count:
            OCR_STATE.set(context, COMPLETED)
            return graceful_complete("ocr completed")
        return go_to(OcrBox, BoxInput(input.collection_id, input.box_number + 1, input.box_count))


# dex:group group-id:color group-label:"Color correction"
# dex:explanation text:"Clean up the images of one box, then move to the next box."
class ColorBox(Step[BoxInput]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=60),
            heartbeat_timeout=timedelta(minutes=60),
            execute_retry=RetryPolicy(total_duration=timedelta(days=7)),
        ).on_execute_failure_proceed_to(ColorFailed)

    def wait_for(self, context: Context, input: BoxInput) -> Wait:
        if input.box_number == 1 or STOP_REQUESTED.get(context):
            return Wait.skip_immediately()
        # The 1-minute pause between boxes; a stop request ends it early.
        return Wait.any_of(Timer.by_duration(PAUSE_BETWEEN_BOXES), CC_STOP.for_one())

    def execute(self, context: Context, input: BoxInput) -> StepDecision:
        if STOP_REQUESTED.get(context):
            CC_STATE.set(context, STOPPED)
            return graceful_complete("color correction stopped")
        call_service("/color-correction/boxes", "color", input)
        CC_DONE.set(context, input.box_number)
        if input.box_number >= input.box_count:
            CC_STATE.set(context, COMPLETED)
            return graceful_complete("color correction completed")
        return go_to(ColorBox, BoxInput(input.collection_id, input.box_number + 1, input.box_count))


# dex:group group-id:ocr group-label:"Text recognition"
# dex:explanation text:"The OCR lane gave up after exhausting retries; record it as stopped early."
class OcrFailed(Step[BoxInput]):
    def execute(self, context: Context, input: BoxInput) -> StepDecision:
        OCR_STATE.set(context, FAILED)
        err = context.recovery_error
        OCR_FAILURE.set(context, err.detail if err is not None else "failed")
        return graceful_complete("ocr failed")


# dex:group group-id:color group-label:"Color correction"
# dex:explanation text:"The color lane gave up after exhausting retries; record it as stopped early."
class ColorFailed(Step[BoxInput]):
    def execute(self, context: Context, input: BoxInput) -> StepDecision:
        CC_STATE.set(context, FAILED)
        err = context.recovery_error
        CC_FAILURE.set(context, err.detail if err is not None else "failed")
        return graceful_complete("color correction failed")


class DigitizationFlow(Flow[DigitizationRequest]):
    def __init__(self) -> None:
        self.begin = BeginDigitization()
        self.ocr = OcrBox()
        self.color = ColorBox()
        self.ocr_failed = OcrFailed()
        self.color_failed = ColorFailed()

    def get_steps(self) -> StepList[DigitizationRequest]:
        return StepList.start_step(self.begin).other_steps(
            self.ocr, self.color, self.ocr_failed, self.color_failed)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            TOTAL_BOXES, STOP_REQUESTED, OCR_DONE, CC_DONE, OCR_STATE, CC_STATE,
            OCR_FAILURE, CC_FAILURE, OCR_STOP, CC_STOP)

    @rpc(timeout=timedelta(seconds=30))
    def stop_digitization(self, context: Context) -> RPCResult[str]:
        """Stop both lanes: each finishes its current box and starts no other."""
        STOP_REQUESTED.set(context, True)
        OCR_STOP.publish(context, True)  # wakes a lane that is in its pause
        CC_STOP.publish(context, True)
        return RPCResult("stop requested")
