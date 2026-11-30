"""Digitization of one collection: an OCR lane and a color correction lane.

One Flow per collection (one lifecycle). The two lanes are parallel branches
that never wait for each other; a Join ends the Flow when both have finished
or stopped. Each box is one committed Step execution, so a restart never
repeats a finished box.
"""
from dataclasses import dataclass
from datetime import timedelta
from enum import Enum

from dex import (
    Attribute, Channel, Context, AsyncContext, Flow, Join, JoinRound,
    PersistenceSchema, RetryPolicy, RPCResult, Step, StepDecision, StepList,
    StepMovement, StepOptions, Timer, Wait, go_to, go_to_many,
    graceful_complete, force_fail, rpc,
)

from archive.services import BoxService

MAX_BOXES = 2000
PAUSE_BETWEEN_BOXES = timedelta(minutes=1)  # service rule, same customer
BOX_CALL_TIMEOUT = timedelta(minutes=30)    # a box takes 5-20 minutes


class LaneStatus(str, Enum):
    RUNNING = "running"
    COMPLETED = "completed"
    STOPPED_EARLY = "stopped_early"
    FAILED = "failed"


@dataclass(frozen=True)
class DigitizationRequest:
    collection_id: str
    customer_id: str
    box_count: int


@dataclass(frozen=True)
class LaneInput:
    request: DigitizationRequest
    box_index: int  # 0-based box to process next
    join_round: JoinRound


@dataclass(frozen=True)
class AwaitInput:
    request: DigitizationRequest
    join_round: JoinRound


@dataclass(frozen=True)
class LaneOutcome:
    lane: str
    status: str
    boxes_done: int
    detail: str = ""


@dataclass(frozen=True)
class DigitizationResult:
    ocr: LaneOutcome
    color_correction: LaneOutcome


@dataclass(frozen=True)
class StopResult:
    ocr_stop_requested: bool
    color_correction_stop_requested: bool


# Durable state. Status is the user-visible truth; done counts are committed
# in the same Execute as the box's result.
BOX_TOTAL = Attribute("box-total", int)
OCR_BOXES_DONE = Attribute("ocr-boxes-done", int)
OCR_STATUS = Attribute("ocr-status", LaneStatus)
OCR_STOP_REQUESTED = Attribute("ocr-stop-requested", bool)
OCR_STOP_WAKEUP = Channel("ocr-stop-wakeup", bool)
COLOR_BOXES_DONE = Attribute("color-correction-boxes-done", int)
COLOR_STATUS = Attribute("color-correction-status", LaneStatus)
COLOR_STOP_REQUESTED = Attribute("color-correction-stop-requested", bool)
COLOR_STOP_WAKEUP = Channel("color-correction-stop-wakeup", bool)
LANE_FINISHED = Join("lane-finished", LaneOutcome)


def _box_step_options() -> StepOptions:
    # One provider call per Execute, silent for up to 20 minutes.
    return StepOptions(
        execute_method_timeout=BOX_CALL_TIMEOUT,
        heartbeat_timeout=BOX_CALL_TIMEOUT,
        execute_retry=RetryPolicy(
            maximum_attempts=3,
            total_duration=3 * BOX_CALL_TIMEOUT + timedelta(minutes=10),
        ),
    )


def _box_ref(request: DigitizationRequest, box_index: int) -> str:
    return f"{request.collection_id}/box-{box_index + 1:04d}"


# dex:group group-id:setup group-label:"Setup"
# dex:explanation text:"Record the starting state and launch the OCR lane, the color correction lane and the final join together."
class StartLanes(Step[DigitizationRequest]):
    def execute(self, context: Context, input: DigitizationRequest) -> StepDecision:
        if not 1 <= input.box_count <= MAX_BOXES:
            return force_fail(f"box_count must be 1..{MAX_BOXES}, got {input.box_count}")
        BOX_TOTAL.set(context, input.box_count)
        OCR_STATUS.set(context, LaneStatus.RUNNING)
        COLOR_STATUS.set(context, LaneStatus.RUNNING)
        return go_to_many(*LANE_FINISHED.fork(
            context,
            [
                lambda r: StepMovement.of(RecognizeOcrBox, LaneInput(input, 0, r)),
                lambda r: StepMovement.of(CorrectBoxColors, LaneInput(input, 0, r)),
            ],
            lambda r: StepMovement.of(AwaitBothLanes, AwaitInput(input, r)),
        ))


# dex:group group-id:ocr group-label:"Text recognition"
# dex:explanation text:"Run OCR on the next box unless a stop was requested, then pause or finish the lane."
class RecognizeOcrBox(Step[LaneInput]):
    def __init__(self, service: BoxService) -> None:
        self._service = service

    def get_step_options(self) -> StepOptions:
        return _box_step_options().on_execute_failure_proceed_to(FailOcrLane)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: LaneInput
    ) -> StepDecision:
        done = OCR_BOXES_DONE.get(context)
        if OCR_STOP_REQUESTED.get(context):
            OCR_STATUS.set(context, LaneStatus.STOPPED_EARLY)
            return LANE_FINISHED.end_branch(
                context, input.join_round, LaneOutcome("ocr", LaneStatus.STOPPED_EARLY.value, done)
            )
        await self._service(
            _box_ref(input.request, input.box_index),
            f"{context.flow_id}/ocr/{input.box_index}",
        )
        done = input.box_index + 1
        OCR_BOXES_DONE.set(context, done)
        if done >= input.request.box_count:
            OCR_STATUS.set(context, LaneStatus.COMPLETED)
            return LANE_FINISHED.end_branch(
                context, input.join_round, LaneOutcome("ocr", LaneStatus.COMPLETED.value, done)
            )
        return go_to(PauseBeforeNextOcrBox, LaneInput(input.request, done, input.join_round))


# dex:group group-id:ocr group-label:"Text recognition"
# dex:explanation text:"Wait the one minute the service requires between boxes; a stop request ends the wait early."
class PauseBeforeNextOcrBox(Step[LaneInput]):
    def wait_for(self, context: Context, input: LaneInput) -> Wait:
        return Wait.any_of(Timer.by_duration(PAUSE_BETWEEN_BOXES), OCR_STOP_WAKEUP.for_one())

    def execute(self, context: Context, input: LaneInput) -> StepDecision:
        # RecognizeOcrBox reads the durable stop flag, so a stop wake-up and an
        # expired Timer take the same path.
        return go_to(RecognizeOcrBox, input)


# dex:group group-id:ocr group-label:"Text recognition"
# dex:explanation text:"Record that the OCR lane failed after retries so the other lane is not blocked."
class FailOcrLane(Step[LaneInput]):
    def execute(self, context: Context, input: LaneInput) -> StepDecision:
        failure = context.recovery_error
        OCR_STATUS.set(context, LaneStatus.FAILED)
        return LANE_FINISHED.end_branch(
            context, input.join_round,
            LaneOutcome("ocr", LaneStatus.FAILED.value, OCR_BOXES_DONE.get(context),
                        failure.detail if failure is not None else ""),
        )


# dex:group group-id:color group-label:"Color correction"
# dex:explanation text:"Color correct the next box unless a stop was requested, then pause or finish the lane."
class CorrectBoxColors(Step[LaneInput]):
    def __init__(self, service: BoxService) -> None:
        self._service = service

    def get_step_options(self) -> StepOptions:
        return _box_step_options().on_execute_failure_proceed_to(FailColorCorrectionLane)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: LaneInput
    ) -> StepDecision:
        done = COLOR_BOXES_DONE.get(context)
        if COLOR_STOP_REQUESTED.get(context):
            COLOR_STATUS.set(context, LaneStatus.STOPPED_EARLY)
            return LANE_FINISHED.end_branch(
                context, input.join_round,
                LaneOutcome("color_correction", LaneStatus.STOPPED_EARLY.value, done),
            )
        await self._service(
            _box_ref(input.request, input.box_index),
            f"{context.flow_id}/color/{input.box_index}",
        )
        done = input.box_index + 1
        COLOR_BOXES_DONE.set(context, done)
        if done >= input.request.box_count:
            COLOR_STATUS.set(context, LaneStatus.COMPLETED)
            return LANE_FINISHED.end_branch(
                context, input.join_round,
                LaneOutcome("color_correction", LaneStatus.COMPLETED.value, done),
            )
        return go_to(PauseBeforeNextColorBox, LaneInput(input.request, done, input.join_round))


# dex:group group-id:color group-label:"Color correction"
# dex:explanation text:"Wait the one minute the service requires between boxes; a stop request ends the wait early."
class PauseBeforeNextColorBox(Step[LaneInput]):
    def wait_for(self, context: Context, input: LaneInput) -> Wait:
        return Wait.any_of(Timer.by_duration(PAUSE_BETWEEN_BOXES), COLOR_STOP_WAKEUP.for_one())

    def execute(self, context: Context, input: LaneInput) -> StepDecision:
        return go_to(CorrectBoxColors, input)


# dex:group group-id:color group-label:"Color correction"
# dex:explanation text:"Record that the color correction lane failed after retries so the other lane is not blocked."
class FailColorCorrectionLane(Step[LaneInput]):
    def execute(self, context: Context, input: LaneInput) -> StepDecision:
        failure = context.recovery_error
        COLOR_STATUS.set(context, LaneStatus.FAILED)
        return LANE_FINISHED.end_branch(
            context, input.join_round,
            LaneOutcome("color_correction", LaneStatus.FAILED.value,
                        COLOR_BOXES_DONE.get(context),
                        failure.detail if failure is not None else ""),
        )


# dex:group group-id:setup group-label:"Setup"
# dex:explanation text:"Wait until both lanes have finished or stopped, then close the digitization with both outcomes."
class AwaitBothLanes(Step[AwaitInput]):
    def wait_for(self, context: Context, input: AwaitInput) -> Wait:
        return Wait.until(LANE_FINISHED.for_all_branches(input.join_round))

    def execute(self, context: Context, input: AwaitInput) -> StepDecision:
        by_lane = {o.lane: o for o in LANE_FINISHED.branch_results(context, input.join_round)}
        return graceful_complete(DigitizationResult(by_lane["ocr"], by_lane["color_correction"]))


class DigitizationFlow(Flow[DigitizationRequest]):
    def __init__(self, ocr_service: BoxService, color_correction_service: BoxService) -> None:
        self.start_lanes = StartLanes()
        self.recognize_ocr_box = RecognizeOcrBox(ocr_service)
        self.pause_before_next_ocr_box = PauseBeforeNextOcrBox()
        self.fail_ocr_lane = FailOcrLane()
        self.correct_box_colors = CorrectBoxColors(color_correction_service)
        self.pause_before_next_color_box = PauseBeforeNextColorBox()
        self.fail_color_correction_lane = FailColorCorrectionLane()
        self.await_both_lanes = AwaitBothLanes()

    def get_steps(self) -> StepList[DigitizationRequest]:
        return StepList.start_step(self.start_lanes).other_steps(
            self.recognize_ocr_box, self.pause_before_next_ocr_box, self.fail_ocr_lane,
            self.correct_box_colors, self.pause_before_next_color_box,
            self.fail_color_correction_lane, self.await_both_lanes,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            BOX_TOTAL, OCR_BOXES_DONE, OCR_STATUS, OCR_STOP_REQUESTED, OCR_STOP_WAKEUP,
            COLOR_BOXES_DONE, COLOR_STATUS, COLOR_STOP_REQUESTED, COLOR_STOP_WAKEUP,
            LANE_FINISHED,
        )

    @rpc(timeout=timedelta(seconds=10))
    def stop_digitization(self, context: Context) -> RPCResult[StopResult]:
        """Ask both lanes to stop after the box they are working on.

        A lane that already completed, stopped or failed is left unchanged, so
        a late stop never turns a finished lane into "stopped early".
        """
        ocr = OCR_STATUS.get(context) == LaneStatus.RUNNING
        color = COLOR_STATUS.get(context) == LaneStatus.RUNNING
        if ocr and not OCR_STOP_REQUESTED.get(context):
            OCR_STOP_REQUESTED.set(context, True)
            OCR_STOP_WAKEUP.publish(context, True)
        if color and not COLOR_STOP_REQUESTED.get(context):
            COLOR_STOP_REQUESTED.set(context, True)
            COLOR_STOP_WAKEUP.publish(context, True)
        return RPCResult(StopResult(ocr, color))
