from dataclasses import dataclass
from datetime import timedelta

from dex import (Attribute, Channel, Context, Flow, PersistenceSchema, RPCResult,
                 Step, StepDecision, StepList, StepMovement, StepOptions, RetryPolicy, Timer,
                 Wait, dead_end, go_to, go_to_many, graceful_complete, rpc)


@dataclass(frozen=True)
class Digitization:
    customer_id: str
    boxes: int


STOP = Attribute('stop-requested', bool)
TOTAL = Attribute('total-boxes', int)
CUSTOMER = Attribute('customer-id', str)
OCR_DONE = Attribute('ocr-done', int)
COLOR_DONE = Attribute('color-done', int)
OCR_EARLY = Attribute('ocr-stopped-early', bool)
COLOR_EARLY = Attribute('color-stopped-early', bool)
OCR_STOP = Channel('ocr-stop', bool)
COLOR_STOP = Channel('color-stop', bool)
OCR_FINISHED = Channel('ocr-finished', bool)
COLOR_FINISHED = Channel('color-finished', bool)


def recognize_text(customer_id: str, box: int, operation_id: str) -> str:
    """Fixed-result stand-in. A real service must honor operation_id idempotently."""
    return 'recognized'


def correct_color(customer_id: str, box: int, operation_id: str) -> str:
    """Fixed-result stand-in. A real service must honor operation_id idempotently."""
    return 'corrected'


# dex:group group-id:begin group-label:"Begin"
# dex:explanation text:"Record the collection and launch both independent tracks."
class BeginDigitization(Step[Digitization]):
    def execute(self, context: Context, input: Digitization) -> StepDecision:
        if not input.customer_id.strip() or not 1 <= input.boxes <= 2000:
            raise ValueError('customer_id is required and boxes must be between 1 and 2000')
        TOTAL.set(context, input.boxes)
        CUSTOMER.set(context, input.customer_id)
        return go_to_many(StepMovement.of(ReserveOcrBox, None),
                          StepMovement.of(ReserveColorBox, None),
                          StepMovement.of(AwaitTracks, None))


# dex:group group-id:ocr group-label:"Text recognition"
# dex:explanation text:"Reserve the next OCR box unless a stop was requested."
class ReserveOcrBox(Step[None]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STOP.lock(),))

    def execute(self, context: Context, input: None) -> StepDecision:
        if STOP.get(context):
            OCR_EARLY.set(context, OCR_DONE.get(context) < TOTAL.get(context))
            OCR_FINISHED.publish(context, True)
            return dead_end()
        return go_to(RecognizeBox, OCR_DONE.get(context) + 1)


# dex:group group-id:ocr group-label:"Text recognition"
# dex:explanation text:"Recognize one complete box and checkpoint its result."
class RecognizeBox(Step[int]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(minutes=25), heartbeat_timeout=timedelta(minutes=25), execute_retry=RetryPolicy(maximum_attempts=3, total_duration=timedelta(minutes=80)))

    def execute(self, context: Context, input: int) -> StepDecision:
        recognize_text(CUSTOMER.get(context), input, f'{context.flow_id}/ocr/{input}')
        OCR_DONE.set(context, input)
        if input == TOTAL.get(context):
            OCR_EARLY.set(context, False)
            OCR_FINISHED.publish(context, True)
            return dead_end()
        return go_to(PauseOcr, None)


# dex:group group-id:ocr group-label:"Text recognition"
# dex:explanation text:"Pause one minute between OCR boxes or wake on stop."
class PauseOcr(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.any_of(Timer.by_duration(timedelta(minutes=1)), OCR_STOP.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        return go_to(ReserveOcrBox, None)


# dex:group group-id:color group-label:"Color correction"
# dex:explanation text:"Reserve the next color correction box unless a stop was requested."
class ReserveColorBox(Step[None]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STOP.lock(),))

    def execute(self, context: Context, input: None) -> StepDecision:
        if STOP.get(context):
            COLOR_EARLY.set(context, COLOR_DONE.get(context) < TOTAL.get(context))
            COLOR_FINISHED.publish(context, True)
            return dead_end()
        return go_to(CorrectBox, COLOR_DONE.get(context) + 1)


# dex:group group-id:color group-label:"Color correction"
# dex:explanation text:"Correct one complete box and checkpoint its result."
class CorrectBox(Step[int]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(minutes=25), heartbeat_timeout=timedelta(minutes=25), execute_retry=RetryPolicy(maximum_attempts=3, total_duration=timedelta(minutes=80)))

    def execute(self, context: Context, input: int) -> StepDecision:
        correct_color(CUSTOMER.get(context), input, f'{context.flow_id}/color/{input}')
        COLOR_DONE.set(context, input)
        if input == TOTAL.get(context):
            COLOR_EARLY.set(context, False)
            COLOR_FINISHED.publish(context, True)
            return dead_end()
        return go_to(PauseColor, None)


# dex:group group-id:color group-label:"Color correction"
# dex:explanation text:"Pause one minute between color correction boxes or wake on stop."
class PauseColor(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.any_of(Timer.by_duration(timedelta(minutes=1)), COLOR_STOP.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        return go_to(ReserveColorBox, None)


# dex:group group-id:finish group-label:"Finish"
# dex:explanation text:"Wait for both tracks to finish or stop."
class AwaitTracks(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.all_of(OCR_FINISHED.for_one(), COLOR_FINISHED.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        return graceful_complete('digitization finished')


class ArchiveDigitization(Flow[Digitization]):
    def __init__(self) -> None:
        self.begin = BeginDigitization()
        self.reserve_ocr = ReserveOcrBox()
        self.ocr = RecognizeBox()
        self.pause_ocr = PauseOcr()
        self.reserve_color = ReserveColorBox()
        self.color = CorrectBox()
        self.pause_color = PauseColor()
        self.await_tracks = AwaitTracks()

    def get_steps(self) -> StepList[Digitization]:
        return StepList.start_step(self.begin).other_steps(self.reserve_ocr, self.ocr, self.pause_ocr, self.reserve_color, self.color, self.pause_color, self.await_tracks)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STOP, TOTAL, CUSTOMER, OCR_DONE, COLOR_DONE, OCR_EARLY, COLOR_EARLY, OCR_STOP, COLOR_STOP, OCR_FINISHED, COLOR_FINISHED)

    @rpc(lock_attributes=(STOP.lock(),))
    def stop_digitization(self, context: Context) -> RPCResult[bool]:
        if not STOP.get(context):
            STOP.set(context, True)
            OCR_STOP.publish(context, True)
            COLOR_STOP.publish(context, True)
        return RPCResult(True)
