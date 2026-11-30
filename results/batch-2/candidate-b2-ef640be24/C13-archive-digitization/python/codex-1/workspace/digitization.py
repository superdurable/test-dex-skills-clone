"""Durable collection processing. Service implementations are fixed-result stubs."""
from dataclasses import dataclass
from datetime import timedelta

from dex import (Attribute, Channel, Context, Flow, PersistenceSchema, RPCResult,
                 Step, StepDecision, StepList, StepMovement, StepOptions, Timer,
                 Wait, dead_end, go_to, go_to_many, graceful_complete, rpc)


@dataclass(frozen=True)
class Collection:
    customer_id: str
    collection_id: str
    boxes: int


@dataclass(frozen=True)
class Progress:
    done: int = 0
    stopped_early: bool = False
    finished: bool = False
    in_flight: int = 0


STOP = Attribute("stop-requested", bool)
OCR = Attribute("ocr-progress", Progress)
COLOR = Attribute("color-progress", Progress)
OCR_STOP = Channel("ocr-stop", bool)
COLOR_STOP = Channel("color-stop", bool)
DONE = Channel("branches-finished", str)


def recognize_text(customer_id: str, collection_id: str, box: int, operation_id: str) -> str:
    return "recognized"


def correct_color(customer_id: str, collection_id: str, box: int, operation_id: str) -> str:
    return "corrected"


def reserve(context: Context, collection: Collection, progress: Attribute) -> bool:
    p = progress.get(context) or Progress()
    if STOP.get(context):
        progress.set(context, Progress(p.done, p.done < collection.boxes, True, 0))
        return False
    progress.set(context, Progress(p.done, False, False, p.done + 1))
    return True


def finish_box(context: Context, collection: Collection, progress: Attribute) -> bool:
    p = progress.get(context)
    done = p.in_flight
    finished = done == collection.boxes
    progress.set(context, Progress(done, False, finished, 0))
    return finished


# dex:group group-id:start group-label:"Start"
# dex:explanation text:"Start both independent processing branches."
class StartCollection(Step[Collection]):
    def execute(self, context: Context, input: Collection) -> StepDecision:
        OCR.set(context, Progress())
        COLOR.set(context, Progress())
        return go_to_many(StepMovement.of(ReserveOcr, input), StepMovement.of(ReserveColor, input), StepMovement.of(JoinBranches, input))


# dex:group group-id:ocr group-label:"Text recognition"
# dex:explanation text:"Reserve the next OCR box unless stopping was requested."
class ReserveOcr(Step[Collection]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STOP.lock(),))

    def execute(self, context: Context, input: Collection) -> StepDecision:
        if not reserve(context, input, OCR):
            DONE.publish(context, "ocr")
            return dead_end()
        return go_to(ProcessOcr, input)


# dex:group group-id:ocr group-label:"Text recognition"
# dex:explanation text:"Recognize one reserved box and record its completion."
class ProcessOcr(Step[Collection]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(minutes=30), heartbeat_timeout=timedelta(minutes=25))

    def execute(self, context: Context, input: Collection) -> StepDecision:
        box = OCR.get(context).in_flight
        recognize_text(input.customer_id, input.collection_id, box, f"{context.flow_id}:ocr:{box}")
        if finish_box(context, input, OCR):
            DONE.publish(context, "ocr")
            return dead_end()
        return go_to(PauseOcr, input)


# dex:group group-id:ocr group-label:"Text recognition"
# dex:explanation text:"Wait one minute or wake for a stop request."
class PauseOcr(Step[Collection]):
    def wait_for(self, context: Context, input: Collection) -> Wait:
        return Wait.any_of(OCR_STOP.for_one(), Timer.by_duration(timedelta(minutes=1)))

    def execute(self, context: Context, input: Collection) -> StepDecision:
        return go_to(ReserveOcr, input)


# dex:group group-id:color group-label:"Color correction"
# dex:explanation text:"Reserve the next color correction box unless stopping was requested."
class ReserveColor(Step[Collection]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STOP.lock(),))

    def execute(self, context: Context, input: Collection) -> StepDecision:
        if not reserve(context, input, COLOR):
            DONE.publish(context, "color")
            return dead_end()
        return go_to(ProcessColor, input)


# dex:group group-id:color group-label:"Color correction"
# dex:explanation text:"Correct one reserved box and record its completion."
class ProcessColor(Step[Collection]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(minutes=30), heartbeat_timeout=timedelta(minutes=25))

    def execute(self, context: Context, input: Collection) -> StepDecision:
        box = COLOR.get(context).in_flight
        correct_color(input.customer_id, input.collection_id, box, f"{context.flow_id}:color:{box}")
        if finish_box(context, input, COLOR):
            DONE.publish(context, "color")
            return dead_end()
        return go_to(PauseColor, input)


# dex:group group-id:color group-label:"Color correction"
# dex:explanation text:"Wait one minute or wake for a stop request."
class PauseColor(Step[Collection]):
    def wait_for(self, context: Context, input: Collection) -> Wait:
        return Wait.any_of(COLOR_STOP.for_one(), Timer.by_duration(timedelta(minutes=1)))

    def execute(self, context: Context, input: Collection) -> StepDecision:
        return go_to(ReserveColor, input)


# dex:group group-id:finish group-label:"Finish"
# dex:explanation text:"Complete after both processing branches finish."
class JoinBranches(Step[Collection]):
    def wait_for(self, context: Context, input: Collection) -> Wait:
        return Wait.until(DONE.for_n(2))

    def execute(self, context: Context, input: Collection) -> StepDecision:
        return graceful_complete("finished")


class DigitizationFlow(Flow[Collection]):
    def __init__(self) -> None:
        self.start = StartCollection()
        self.reserve_ocr = ReserveOcr()
        self.process_ocr = ProcessOcr()
        self.pause_ocr = PauseOcr()
        self.reserve_color = ReserveColor()
        self.process_color = ProcessColor()
        self.pause_color = PauseColor()
        self.join = JoinBranches()

    def get_steps(self) -> StepList[Collection]:
        return StepList.start_step(self.start).other_steps(self.reserve_ocr, self.process_ocr, self.pause_ocr, self.reserve_color, self.process_color, self.pause_color, self.join)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STOP, OCR, COLOR, OCR_STOP, COLOR_STOP, DONE)

    @rpc(lock_attributes=(STOP.lock(),), is_transactional=True)
    def stop_digitization(self, context: Context) -> RPCResult[str]:
        if not STOP.get(context):
            STOP.set(context, True)
            OCR_STOP.publish(context, True)
            COLOR_STOP.publish(context, True)
        return RPCResult("stop requested")
