"""Digitization of one collection: an OCR track and a color-correction track.

One Flow per collection (Flow ID derived from the collection ID). The two
tracks are parallel branches of one lifecycle and never wait for each other.
Each track processes one box per Execute, so a box is either fully recorded as
done or not at all; a restart resumes at the first unrecorded box.
"""

from dataclasses import dataclass
from datetime import timedelta
from typing import Callable

from dex import (
    Attribute,
    Channel,
    Context,
    Flow,
    Join,
    JoinRound,
    PersistenceSchema,
    RPCResult,
    RetryPolicy,
    Step,
    StepDecision,
    StepList,
    StepMovement,
    StepOptions,
    Wait,
    Timer,
    force_fail,
    go_to,
    go_to_many,
    graceful_complete,
    rpc,
)

from archive.services import BoxRequest, ServiceResult

MAX_BOXES = 2000
PAUSE_BETWEEN_BOXES = timedelta(minutes=1)
BOX_TIMEOUT = timedelta(minutes=45)  # a box takes 5 to 20 minutes

RUNNING = "RUNNING"
COMPLETED = "COMPLETED"
STOPPED = "STOPPED"
FAILED = "FAILED"

OCR = "ocr"
COLOR = "color"
KINDS = (OCR, COLOR)


@dataclass(frozen=True)
class DigitizationRequest:
    collection_id: str
    box_count: int


@dataclass(frozen=True)
class StopRequest:
    kinds: tuple[str, ...] = ()  # empty means every kind


@dataclass(frozen=True)
class BoxJob:
    collection_id: str
    box_count: int
    next_box: int
    round: JoinRound


@dataclass(frozen=True)
class KindOutcome:
    kind: str
    state: str
    boxes_done: int


@dataclass(frozen=True)
class DigitizationStatus:
    kind: str
    boxes_done: int
    box_count: int
    state: str  # RUNNING, COMPLETED, STOPPED or FAILED
    stopped_early: bool


class KindState:
    """Durable definitions for one kind of work."""

    def __init__(self, kind: str) -> None:
        self.kind = kind
        self.boxes_done = Attribute(f"{kind}-boxes-done", int)
        self.state = Attribute(f"{kind}-state", str)
        self.stop_requested = Attribute(f"{kind}-stop-requested", bool)
        # Only wakes the pause; the Attribute is the source of truth.
        self.stop_signal = Channel(f"{kind}-stop-signal", bool)

    def schema_items(self) -> list[object]:
        return [self.boxes_done, self.state, self.stop_requested, self.stop_signal]


BOX_COUNT = Attribute("box-count", int)
OCR_STATE = KindState(OCR)
COLOR_STATE = KindState(COLOR)

ServiceFn = Callable[[BoxRequest], ServiceResult]


def advance(
    context: Context, kind_state: KindState, service: ServiceFn, input: BoxJob
) -> BoxJob | KindOutcome:
    """Handle one turn of a track: the next job, or the final outcome."""
    kind = kind_state.kind
    if kind_state.stop_requested.get(context):
        kind_state.state.set(context, STOPPED)
        return KindOutcome(kind, STOPPED, input.next_box)
    if input.next_box >= input.box_count:
        kind_state.state.set(context, COMPLETED)
        return KindOutcome(kind, COMPLETED, input.next_box)
    key = f"{kind}-{input.collection_id}-{input.next_box}"
    result = service(BoxRequest(input.collection_id, input.next_box, key))
    if not result.ok:
        raise RuntimeError(f"{kind} failed on box {input.next_box}: {result.detail}")
    done = input.next_box + 1
    kind_state.boxes_done.set(context, done)  # committed with the decision
    if done >= input.box_count:  # no pause after the last box
        kind_state.state.set(context, COMPLETED)
        return KindOutcome(kind, COMPLETED, done)
    return BoxJob(input.collection_id, input.box_count, done, input.round)


# dex:group group-id:setup group-label:"Setup"
# dex:explanation text:"Validate the request and start the OCR and color tracks."
class StartTracks(Step[DigitizationRequest]):
    def __init__(self, join: Join[KindOutcome]) -> None:
        self.join = join

    def execute(self, context: Context, input: DigitizationRequest) -> StepDecision:
        if not 0 <= input.box_count <= MAX_BOXES:
            return force_fail(f"box_count must be between 0 and {MAX_BOXES}")
        BOX_COUNT.set(context, input.box_count)
        OCR_STATE.state.set(context, RUNNING)
        COLOR_STATE.state.set(context, RUNNING)
        return go_to_many(
            *self.join.fork(
                context,
                [
                    lambda r: StepMovement.of(
                        OcrBoxes, BoxJob(input.collection_id, input.box_count, 0, r)
                    ),
                    lambda r: StepMovement.of(
                        ColorBoxes, BoxJob(input.collection_id, input.box_count, 0, r)
                    ),
                ],
                lambda r: StepMovement.of(AwaitTracks, r),
            )
        )


# dex:group group-id:ocr group-label:"Text recognition"
# dex:explanation text:"Recognize the text of one box, pause a minute, then do the next box or finish."
class OcrBoxes(Step[BoxJob]):
    def __init__(self, service: ServiceFn, join: Join[KindOutcome]) -> None:
        self.service = service
        self.join = join

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=BOX_TIMEOUT,
            execute_retry=RetryPolicy(maximum_attempts=3),
        ).on_execute_failure_proceed_to(OcrFailure)

    def wait_for(self, context: Context, input: BoxJob) -> Wait:
        if input.next_box == 0:
            return Wait.skip_immediately()
        # The 1 minute pause between two boxes; a stop request ends it early.
        return Wait.any_of(
            Timer.by_duration(PAUSE_BETWEEN_BOXES), OCR_STATE.stop_signal.for_one()
        )

    def execute(self, context: Context, input: BoxJob) -> StepDecision:
        next_job = advance(context, OCR_STATE, self.service, input)
        if isinstance(next_job, KindOutcome):
            return self.join.end_branch(context, input.round, next_job)
        return go_to(OcrBoxes, next_job)


# dex:group group-id:ocr group-label:"Text recognition"
# dex:explanation text:"Record that text recognition failed so the digitization can still end."
class OcrFailure(Step[BoxJob]):
    def __init__(self, join: Join[KindOutcome]) -> None:
        self.join = join

    def execute(self, context: Context, input: BoxJob) -> StepDecision:
        OCR_STATE.state.set(context, FAILED)
        return self.join.end_branch(
            context, input.round, KindOutcome(OCR, FAILED, input.next_box)
        )


# dex:group group-id:color group-label:"Color correction"
# dex:explanation text:"Correct the colors of one box, pause a minute, then do the next box or finish."
class ColorBoxes(Step[BoxJob]):
    def __init__(self, service: ServiceFn, join: Join[KindOutcome]) -> None:
        self.service = service
        self.join = join

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=BOX_TIMEOUT,
            execute_retry=RetryPolicy(maximum_attempts=3),
        ).on_execute_failure_proceed_to(ColorFailure)

    def wait_for(self, context: Context, input: BoxJob) -> Wait:
        if input.next_box == 0:
            return Wait.skip_immediately()
        # The 1 minute pause between two boxes; a stop request ends it early.
        return Wait.any_of(
            Timer.by_duration(PAUSE_BETWEEN_BOXES), COLOR_STATE.stop_signal.for_one()
        )

    def execute(self, context: Context, input: BoxJob) -> StepDecision:
        next_job = advance(context, COLOR_STATE, self.service, input)
        if isinstance(next_job, KindOutcome):
            return self.join.end_branch(context, input.round, next_job)
        return go_to(ColorBoxes, next_job)


# dex:group group-id:color group-label:"Color correction"
# dex:explanation text:"Record that color correction failed so the digitization can still end."
class ColorFailure(Step[BoxJob]):
    def __init__(self, join: Join[KindOutcome]) -> None:
        self.join = join

    def execute(self, context: Context, input: BoxJob) -> StepDecision:
        COLOR_STATE.state.set(context, FAILED)
        return self.join.end_branch(
            context, input.round, KindOutcome(COLOR, FAILED, input.next_box)
        )


# dex:group group-id:finish group-label:"Finish"
# dex:explanation text:"Wait until both kinds have finished or stopped, then close the digitization."
class AwaitTracks(Step[JoinRound]):
    def __init__(self, join: Join[KindOutcome]) -> None:
        self.join = join

    def wait_for(self, context: Context, input: JoinRound) -> Wait:
        return Wait.until(self.join.for_all_branches(input))

    def execute(self, context: Context, input: JoinRound) -> StepDecision:
        outcomes = self.join.branch_results(context, input)
        return graceful_complete(
            ",".join(f"{o.kind}:{o.state}:{o.boxes_done}" for o in outcomes)
        )


class DigitizationFlow(Flow[DigitizationRequest]):
    outcomes = Join("track-outcomes", KindOutcome)
    kinds = {OCR: OCR_STATE, COLOR: COLOR_STATE}

    def __init__(self, ocr_service: ServiceFn, color_service: ServiceFn) -> None:
        self.start_tracks = StartTracks(self.outcomes)
        self.ocr_boxes = OcrBoxes(ocr_service, self.outcomes)
        self.ocr_failure = OcrFailure(self.outcomes)
        self.color_boxes = ColorBoxes(color_service, self.outcomes)
        self.color_failure = ColorFailure(self.outcomes)
        self.await_tracks = AwaitTracks(self.outcomes)

    def get_steps(self) -> StepList[DigitizationRequest]:
        return StepList.start_step(self.start_tracks).other_steps(
            self.ocr_boxes,
            self.ocr_failure,
            self.color_boxes,
            self.color_failure,
            self.await_tracks,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        items: list[object] = [BOX_COUNT, self.outcomes]
        for ks in self.kinds.values():
            items.extend(ks.schema_items())
        return PersistenceSchema.of(*items)

    @rpc(timeout=timedelta(seconds=10))
    def stop_digitization(self, context: Context, request: StopRequest) -> RPCResult[str]:
        """Ask kinds to stop. Each finishes its current box and starts no other."""
        wanted = request.kinds or KINDS
        unknown = [k for k in wanted if k not in self.kinds]
        if unknown:
            raise ValueError(f"unknown kind(s): {unknown}")
        for kind in wanted:
            ks = self.kinds[kind]
            if ks.state.get(context) == RUNNING and not ks.stop_requested.get(context):
                ks.stop_requested.set(context, True)
                ks.stop_signal.publish(context, True)
        return RPCResult("accepted")
