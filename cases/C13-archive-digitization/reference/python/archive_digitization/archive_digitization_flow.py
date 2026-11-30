"""ArchiveDigitizationFlow: OCR and image clean-up run side by side, box by box, until done or stopped."""

from __future__ import annotations

from dataclasses import dataclass, field, replace
from datetime import timedelta

from dex import (
    Attribute,
    Context,
    Flow,
    PersistenceSchema,
    RetryPolicy,
    Step,
    StepDecision,
    StepList,
    StepMovement,
    StepOptions,
    Timer,
    Wait,
    go_to,
    go_to_many,
    graceful_complete,
    rpc,
)

from archive_digitization.digitization_services import (
    ColorCorrectionService,
    OcrService,
)


@dataclass(frozen=True)
class DigitizationRequest:
    collection_id: str = field(metadata={"dex_json_name": "collectionId"})
    box_count: int = field(metadata={"dex_json_name": "boxCount"})


@dataclass(frozen=True)
class BoxPosition:
    collection_id: str = field(metadata={"dex_json_name": "collectionId"})
    box_count: int = field(metadata={"dex_json_name": "boxCount"})
    box_number: int = field(metadata={"dex_json_name": "boxNumber"})


# Written only by the stop RPC; each kind reads it before its next box.
STOP_REQUESTED = Attribute("stop-requested", bool)
# Each kind writes only its own two Attributes, so the kinds never contend.
OCR_BOXES_DONE = Attribute("ocr-boxes-done", int)
OCR_STOPPED_EARLY = Attribute("ocr-stopped-early", bool)
CLEANUP_BOXES_DONE = Attribute("cleanup-boxes-done", int)
CLEANUP_STOPPED_EARLY = Attribute("cleanup-stopped-early", bool)

# The service asks for a 1-minute pause between two boxes of one customer.
PAUSE_BETWEEN_BOXES = timedelta(minutes=1)
# Longer than the slowest healthy box and shorter than the 30-minute method timeout.
BOX_CALL_TIMEOUT = timedelta(minutes=25)


def box_step_options() -> StepOptions:
    """A box takes 5 to 20 minutes and the service call is silent meanwhile."""
    return StepOptions(
        execute_method_timeout=timedelta(minutes=30),
        heartbeat_timeout=timedelta(minutes=30),
        execute_retry=RetryPolicy(
            initial_interval=timedelta(minutes=1),
            maximum_interval=timedelta(minutes=10),
            maximum_attempts=3,
            total_duration=timedelta(hours=2),
        ),
    )


# dex:group group-id:start group-label:"Start"
# dex:explanation text:"Start text recognition and image clean-up at the first box, side by side."
class StartDigitization(Step[DigitizationRequest]):
    def execute(self, context: Context, input: DigitizationRequest) -> StepDecision:
        first_box = BoxPosition(
            collection_id=input.collection_id, box_count=input.box_count, box_number=0
        )
        return go_to_many(
            StepMovement.of(RecognizeTextBox, first_box),
            StepMovement.of(CleanUpImagesBox, first_box),
        )


# dex:group group-id:ocr group-label:"Text recognition"
# dex:explanation text:"Recognize the text of one box after the pause, unless the archivist asked to stop."
class RecognizeTextBox(Step[BoxPosition]):
    def __init__(self, ocr: OcrService) -> None:
        self.ocr = ocr

    def get_step_options(self) -> StepOptions:
        return box_step_options()

    def wait_for(self, context: Context, input: BoxPosition) -> Wait:
        if input.box_number == 0:
            return Wait.skip_immediately()
        return Wait.until(Timer.by_duration(PAUSE_BETWEEN_BOXES))

    def execute(self, context: Context, input: BoxPosition) -> StepDecision:
        if STOP_REQUESTED.get(context) is True or input.box_number >= input.box_count:
            OCR_STOPPED_EARLY.set(context, input.box_number < input.box_count)
            return graceful_complete()
        self.ocr.recognize_box(
            f"{context.flow_id}-ocr-{input.box_number}",
            input.collection_id,
            input.box_number,
            BOX_CALL_TIMEOUT,
        )
        OCR_BOXES_DONE.set(context, input.box_number + 1)
        if input.box_number + 1 >= input.box_count:
            return graceful_complete()
        return go_to(RecognizeTextBox, replace(input, box_number=input.box_number + 1))


# dex:group group-id:cleanup group-label:"Image clean-up"
# dex:explanation text:"Clean up the images of one box after the pause, unless the archivist asked to stop."
class CleanUpImagesBox(Step[BoxPosition]):
    def __init__(self, color_correction: ColorCorrectionService) -> None:
        self.color_correction = color_correction

    def get_step_options(self) -> StepOptions:
        return box_step_options()

    def wait_for(self, context: Context, input: BoxPosition) -> Wait:
        if input.box_number == 0:
            return Wait.skip_immediately()
        return Wait.until(Timer.by_duration(PAUSE_BETWEEN_BOXES))

    def execute(self, context: Context, input: BoxPosition) -> StepDecision:
        if STOP_REQUESTED.get(context) is True or input.box_number >= input.box_count:
            CLEANUP_STOPPED_EARLY.set(context, input.box_number < input.box_count)
            return graceful_complete()
        self.color_correction.clean_up_box(
            f"{context.flow_id}-cleanup-{input.box_number}",
            input.collection_id,
            input.box_number,
            BOX_CALL_TIMEOUT,
        )
        CLEANUP_BOXES_DONE.set(context, input.box_number + 1)
        if input.box_number + 1 >= input.box_count:
            return graceful_complete()
        return go_to(CleanUpImagesBox, replace(input, box_number=input.box_number + 1))


class ArchiveDigitizationFlow(Flow[DigitizationRequest]):
    def __init__(
        self, ocr: OcrService, color_correction: ColorCorrectionService
    ) -> None:
        self.start_digitization = StartDigitization()
        self.recognize_text_box = RecognizeTextBox(ocr)
        self.clean_up_images_box = CleanUpImagesBox(color_correction)

    def get_steps(self) -> StepList[DigitizationRequest]:
        return StepList.start_step(self.start_digitization).other_steps(
            self.recognize_text_box,
            self.clean_up_images_box,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            STOP_REQUESTED,
            OCR_BOXES_DONE,
            OCR_STOPPED_EARLY,
            CLEANUP_BOXES_DONE,
            CLEANUP_STOPPED_EARLY,
        )

    @rpc
    def stop_digitization(self, context: Context) -> None:
        """Records the archivist's stop request; running boxes finish and no new box starts."""
        STOP_REQUESTED.set(context, True)
