"""Durable OCR and color correction for an archive collection."""

import asyncio
import hashlib
import json
from dataclasses import dataclass
from datetime import timedelta
from typing import Literal

import httpx
from dex import (
    AsyncContext,
    Attribute,
    Channel,
    Context,
    Flow,
    PersistenceSchema,
    RetryPolicy,
    RPCResult,
    Step,
    StepDecision,
    StepDurability,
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


@dataclass(frozen=True)
class Collection:
    collection_id: str
    box_count: int

    def __post_init__(self) -> None:
        if not self.collection_id.strip():
            raise ValueError("collection ID must be non-empty")
        if type(self.box_count) is not int or not 0 <= self.box_count <= 2000:
            raise ValueError("box count must be an integer from 0 through 2000")


@dataclass(frozen=True)
class TrackProgress:
    boxes_done: int = 0
    phase: Literal["pending", "cooldown", "processing", "completed", "stopped", "failed"] = (
        "pending"
    )
    error: str | None = None


COLLECTION = Attribute("collection", Collection)
OCR_PROGRESS = Attribute("ocr-progress", TrackProgress)
COLOR_PROGRESS = Attribute("color-progress", TrackProgress)
STOP_REQUESTED = Attribute("stop-requested", bool)
OCR_STOP = Channel("stop-ocr", bool)
COLOR_STOP = Channel("stop-color-correction", bool)

COOLDOWN = timedelta(minutes=1)
# The provider can be silent for 20 minutes. Leave room for network and commit time.
HTTP_TIMEOUT_SECONDS = 22 * 60
BOX_ATTEMPT_LIMIT = timedelta(minutes=23)
BOX_RETRY = RetryPolicy(
    initial_interval=timedelta(seconds=2),
    maximum_interval=timedelta(minutes=1),
    maximum_attempts=8,
    total_duration=timedelta(hours=4),
)


def collection_flow_id(collection_id: str) -> str:
    digest = hashlib.sha256(collection_id.encode()).hexdigest()
    return f"archive-digitization-{digest}"


def box_reference(collection_id: str, service: str, box_number: int) -> str:
    identity = json.dumps([collection_id, service, box_number], ensure_ascii=True)
    return "archive-box-" + hashlib.sha256(identity.encode()).hexdigest()


class BoxService:
    def __init__(self, http: httpx.AsyncClient) -> None:
        self.http = http

    async def process(self, service: str, collection: Collection, box_number: int) -> str | None:
        async with asyncio.timeout(HTTP_TIMEOUT_SECONDS):
            response = await self.http.post(
                f"{service}/boxes",
                json={
                    "reference": box_reference(collection.collection_id, service, box_number),
                    "collection_id": collection.collection_id,
                    "box_number": box_number,
                },
            )

        if 400 <= response.status_code < 500 and response.status_code not in (408, 429):
            return f"{service} rejected box {box_number} (HTTP {response.status_code})"

        response.raise_for_status()
        result = response.json()
        if (
            not isinstance(result, dict)
            or result.get("collection_id") != collection.collection_id
            or result.get("box_number") != box_number
            or not result.get("job_number")
        ):
            raise ValueError(f"{service} returned an invalid result for box {box_number}")
        return None


def admission_phase(
    context: Context, collection: Collection, progress: TrackProgress
) -> Literal["completed", "stopped", "processing"]:
    if progress.boxes_done == collection.box_count:
        return "completed"
    if STOP_REQUESTED.get(context):
        return "stopped"
    return "processing"


async def finish_box(
    context: AsyncContext,
    collection: Collection,
    progress: Attribute[TrackProgress],
    services: BoxService | None,
    service: str,
) -> bool:
    if services is None:
        raise RuntimeError("a digitization Worker requires the box service client")

    previous = progress.get(context)
    if previous is None or previous.phase != "processing":
        raise RuntimeError("the box must be admitted before processing")

    box_number = previous.boxes_done + 1
    error = await services.process(service, collection, box_number)
    if error is not None:
        progress.set(context, TrackProgress(previous.boxes_done, "failed", error))
        return True

    if box_number == collection.box_count:
        progress.set(context, TrackProgress(box_number, "completed"))
        return True

    progress.set(context, TrackProgress(box_number, "cooldown"))
    return False


def record_failed_box(context: Context, progress: Attribute[TrackProgress], service: str) -> None:
    previous = progress.get(context) or TrackProgress()
    box_number = previous.boxes_done + 1
    error = f"{service} box {box_number} could not be confirmed after retries"
    progress.set(context, TrackProgress(previous.boxes_done, "failed", error))


# dex:group group-id:collection group-label:"Collection"
# dex:explanation text:"Start the OCR and color correction branches together."
class BeginDigitization(Step[Collection]):
    def execute(self, context: Context, input: Collection) -> StepDecision:
        COLLECTION.set(context, input)
        return go_to_many(
            StepMovement.of(AdmitOcrBox, input),
            StepMovement.of(AdmitColorCorrectionBox, input),
        )


# dex:group group-id:ocr group-label:"OCR"
# dex:explanation text:"Wait for the OCR cooldown or stop request before admitting the next box."
class AdmitOcrBox(Step[Collection]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_lock_attributes=(OCR_PROGRESS.lock(),),
            execute_durability=StepDurability.SYNC,
        )

    def wait_for(self, context: Context, input: Collection) -> Wait:
        progress = OCR_PROGRESS.get(context)
        if progress is None or STOP_REQUESTED.get(context):
            return Wait.skip_immediately()
        return Wait.any_of(Timer.by_duration(COOLDOWN), OCR_STOP.for_one())

    def execute(self, context: Context, input: Collection) -> StepDecision:
        progress = OCR_PROGRESS.get(context) or TrackProgress()
        phase = admission_phase(context, input, progress)
        OCR_PROGRESS.set(context, TrackProgress(progress.boxes_done, phase))
        if phase == "processing":
            return go_to(RecognizeBox, input)
        return graceful_complete()


# dex:group group-id:ocr group-label:"OCR"
# dex:explanation text:"Recognize the text of one box and commit the OCR count."
class RecognizeBox(Step[Collection]):
    def __init__(self, services: BoxService | None) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=BOX_ATTEMPT_LIMIT,
            heartbeat_timeout=BOX_ATTEMPT_LIMIT,
            execute_durability=StepDurability.SYNC,
            execute_retry=BOX_RETRY,
        ).on_execute_failure_proceed_to(RecordOcrFailure)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: Collection
    ) -> StepDecision:
        if await finish_box(context, input, OCR_PROGRESS, self.services, "ocr"):
            return graceful_complete()
        return go_to(AdmitOcrBox, input)


# dex:group group-id:ocr group-label:"OCR"
# dex:explanation text:"Record the OCR box whose completion could not be confirmed."
class RecordOcrFailure(Step[Collection]):
    def execute(self, context: Context, input: Collection) -> StepDecision:
        record_failed_box(context, OCR_PROGRESS, "ocr")
        return graceful_complete()


# dex:group group-id:color group-label:"Color correction"
# dex:explanation text:"Wait for the color correction cooldown or stop request before admitting the next box."
class AdmitColorCorrectionBox(Step[Collection]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_lock_attributes=(COLOR_PROGRESS.lock(),),
            execute_durability=StepDurability.SYNC,
        )

    def wait_for(self, context: Context, input: Collection) -> Wait:
        progress = COLOR_PROGRESS.get(context)
        if progress is None or STOP_REQUESTED.get(context):
            return Wait.skip_immediately()
        return Wait.any_of(Timer.by_duration(COOLDOWN), COLOR_STOP.for_one())

    def execute(self, context: Context, input: Collection) -> StepDecision:
        progress = COLOR_PROGRESS.get(context) or TrackProgress()
        phase = admission_phase(context, input, progress)
        COLOR_PROGRESS.set(context, TrackProgress(progress.boxes_done, phase))
        if phase == "processing":
            return go_to(CorrectBoxColor, input)
        return graceful_complete()


# dex:group group-id:color group-label:"Color correction"
# dex:explanation text:"Correct the images of one box and commit the color correction count."
class CorrectBoxColor(Step[Collection]):
    def __init__(self, services: BoxService | None) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=BOX_ATTEMPT_LIMIT,
            heartbeat_timeout=BOX_ATTEMPT_LIMIT,
            execute_durability=StepDurability.SYNC,
            execute_retry=BOX_RETRY,
        ).on_execute_failure_proceed_to(RecordColorCorrectionFailure)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: Collection
    ) -> StepDecision:
        if await finish_box(context, input, COLOR_PROGRESS, self.services, "color-correction"):
            return graceful_complete()
        return go_to(AdmitColorCorrectionBox, input)


# dex:group group-id:color group-label:"Color correction"
# dex:explanation text:"Record the color correction box whose completion could not be confirmed."
class RecordColorCorrectionFailure(Step[Collection]):
    def execute(self, context: Context, input: Collection) -> StepDecision:
        record_failed_box(context, COLOR_PROGRESS, "color correction")
        return graceful_complete()


class ArchiveDigitization(Flow[Collection]):
    def __init__(self, services: BoxService | None = None) -> None:
        self.begin = BeginDigitization()
        self.admit_ocr = AdmitOcrBox()
        self.recognize = RecognizeBox(services)
        self.ocr_failure = RecordOcrFailure()
        self.admit_color = AdmitColorCorrectionBox()
        self.correct_color = CorrectBoxColor(services)
        self.color_failure = RecordColorCorrectionFailure()

    def get_steps(self) -> StepList[Collection]:
        return StepList.start_step(self.begin).other_steps(
            self.admit_ocr,
            self.recognize,
            self.ocr_failure,
            self.admit_color,
            self.correct_color,
            self.color_failure,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            COLLECTION, OCR_PROGRESS, COLOR_PROGRESS, STOP_REQUESTED, OCR_STOP, COLOR_STOP
        )

    @rpc(lock_attributes=(OCR_PROGRESS.lock(), COLOR_PROGRESS.lock()))
    def request_stop(self, context: Context) -> RPCResult[bool]:
        if not STOP_REQUESTED.get(context):
            STOP_REQUESTED.set(context, True)
            OCR_STOP.publish(context, True)
            COLOR_STOP.publish(context, True)
        return RPCResult(True)
