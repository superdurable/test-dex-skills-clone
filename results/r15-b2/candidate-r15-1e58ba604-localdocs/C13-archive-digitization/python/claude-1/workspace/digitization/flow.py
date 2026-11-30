"""Digitization of one collection: an OCR chain and a color-correction chain run in parallel.

Each chain is a loop of one Step type: one Step execution per box. The box counter is an
Attribute committed together with the Step's result, so a restart never repeats a finished box.
"""
from __future__ import annotations

import json
import os
import urllib.error
import urllib.request
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    Attribute, Channel, Context, Flow, PersistenceSchema, RPCResult, RetryPolicy, Step,
    StepDecision, StepList, StepMovement, StepOptions, Timer, Wait, dead_end, go_to,
    go_to_many, graceful_complete, rpc,
)

PAUSE = timedelta(seconds=60)          # service rule: 1 minute between two boxes
BOX_TIMEOUT = timedelta(minutes=45)    # a box takes 5-20 minutes; generous margin


@dataclass(frozen=True)
class Digitization:
    collection_id: str
    box_count: int


@dataclass(frozen=True)
class BoxWork:
    collection_id: str
    box_count: int


# Per-kind state. Written only by that kind's Steps (and the stop RPC for *_STOP_REQUESTED).
OCR_DONE = Attribute("ocr-boxes-done", int)
OCR_STATE = Attribute("ocr-state", str)      # running | finished | stopped | failed
CC_DONE = Attribute("cc-boxes-done", int)
CC_STATE = Attribute("cc-state", str)
STOP_REQUESTED = Attribute("stop-requested", bool)
TOTAL = Attribute("box-count", int)
OCR_STOP = Channel("ocr-stop", bool)         # wakes the pause timer so a stop is seen at once
CC_STOP = Channel("cc-stop", bool)


def _post(path: str, reference: str, collection_id: str, box: int) -> dict:
    base = os.environ["DEX_TEST_SERVICES_URL"].rstrip("/")
    req = urllib.request.Request(
        base + path,
        data=json.dumps({"reference": reference, "collection_id": collection_id,
                         "box_number": box}).encode(),
        headers={"Content-Type": "application/json"}, method="POST")
    with urllib.request.urlopen(req, timeout=BOX_TIMEOUT.total_seconds()) as r:
        return json.loads(r.read())


class _BoxStep(Step[BoxWork]):
    """One box per execution. Subclasses name their service and state."""
    kind = ""
    path = ""
    done_attr: Attribute = OCR_DONE
    state_attr: Attribute = OCR_STATE
    stop_channel: Channel = OCR_STOP

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=BOX_TIMEOUT,
            heartbeat_timeout=BOX_TIMEOUT + timedelta(minutes=5),  # call is silent while a box runs
            execute_retry=RetryPolicy(total_duration=timedelta(hours=24)),
        )

    def wait_for(self, context: Context, input: BoxWork) -> Wait:
        done = self.done_attr.get(context) or 0
        if done == 0 or self.state_attr.get(context) != "running":
            return Wait.skip_immediately()
        # pause between two boxes; a stop request ends the pause early
        return Wait.any_of(Timer.by_duration(PAUSE), self.stop_channel.for_one())

    def execute(self, context: Context, input: BoxWork) -> StepDecision:
        done = self.done_attr.get(context) or 0
        if STOP_REQUESTED.get(context):
            self.state_attr.set(context, "stopped")
            return graceful_complete(done)
        if done >= input.box_count:
            self.state_attr.set(context, "finished")
            return graceful_complete(done)
        box = done + 1
        # Stable reference per box and kind: a retry or a replayed attempt is ignored by the service.
        _post(self.path, f"{input.collection_id}:{self.kind}:{box}", input.collection_id, box)
        self.done_attr.set(context, box)
        if box >= input.box_count:
            self.state_attr.set(context, "finished")
            return graceful_complete(box)
        return go_to(type(self), input)  # next box; a stop is checked before it starts


class _FailStep(Step[BoxWork]):
    state_attr: Attribute = OCR_STATE

    def execute(self, context: Context, input: BoxWork) -> StepDecision:
        self.state_attr.set(context, "failed")
        return graceful_complete(0)


class OcrBox(_BoxStep):
    kind, path = "ocr", "/ocr/boxes"
    done_attr, state_attr, stop_channel = OCR_DONE, OCR_STATE, OCR_STOP

    def get_step_options(self) -> StepOptions:
        return super().get_step_options().on_execute_failure_proceed_to(OcrFailed)


class ColorBox(_BoxStep):
    kind, path = "color", "/color-correction/boxes"
    done_attr, state_attr, stop_channel = CC_DONE, CC_STATE, CC_STOP

    def get_step_options(self) -> StepOptions:
        return super().get_step_options().on_execute_failure_proceed_to(ColorFailed)


class OcrFailed(_FailStep):
    state_attr = OCR_STATE


class ColorFailed(_FailStep):
    state_attr = CC_STATE


class StartDigitization(Step[Digitization]):
    def execute(self, context: Context, input: Digitization) -> StepDecision:
        OCR_DONE.set(context, 0)
        CC_DONE.set(context, 0)
        OCR_STATE.set(context, "running")
        CC_STATE.set(context, "running")
        work = BoxWork(input.collection_id, input.box_count)
        return go_to_many(StepMovement.of(OcrBox, work), StepMovement.of(ColorBox, work))


class DigitizationFlow(Flow[Digitization]):
    def __init__(self) -> None:
        self.start = StartDigitization()
        self.ocr = OcrBox()
        self.color = ColorBox()
        self.ocr_failed = OcrFailed()
        self.color_failed = ColorFailed()

    def get_steps(self) -> StepList[Digitization]:
        return StepList.start_step(self.start).other_steps(
            self.ocr, self.color, self.ocr_failed, self.color_failed)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(OCR_DONE, OCR_STATE, CC_DONE, CC_STATE, STOP_REQUESTED,
                                    TOTAL, OCR_STOP, CC_STOP)

    @rpc(timeout=timedelta(seconds=10))
    def stop_digitization(self, context: Context) -> RPCResult[bool]:
        """Both kinds finish their current box and start no other. Repeating it is harmless."""
        STOP_REQUESTED.set(context, True)
        OCR_STOP.publish(context, True)
        CC_STOP.publish(context, True)
        return RPCResult(True)
