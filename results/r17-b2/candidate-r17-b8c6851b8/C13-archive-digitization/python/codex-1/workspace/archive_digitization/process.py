from dataclasses import dataclass
from datetime import timedelta
from enum import Enum
from hashlib import sha256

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
            raise ValueError("Collection ID must contain a non-whitespace character")
        if type(self.box_count) is not int or not 0 <= self.box_count <= 2000:
            raise ValueError("Box count must be an integer from 0 to 2000")


class Service(str, Enum):
    OCR = "ocr"
    COLOR_CORRECTION = "color-correction"


@dataclass(frozen=True)
class Box:
    collection: Collection
    service: Service
    number: int = 1


@dataclass(frozen=True)
class Progress:
    boxes_done: int = 0
    status: str = "pending"
    stopped_early: bool = False
    active_box: int | None = None
    error: str | None = None


COLLECTION = Attribute("collection", Collection)
OCR_PROGRESS = Attribute("ocr-progress", Progress)
COLOR_PROGRESS = Attribute("color-correction-progress", Progress)
STOP_REQUESTED = Attribute("stop-requested", bool, writes_require_lock=True)
OCR_STOP = Channel("ocr-stop", bool, publishes_require_lock=STOP_REQUESTED)
COLOR_STOP = Channel("color-correction-stop", bool, publishes_require_lock=STOP_REQUESTED)

COOLDOWN = timedelta(minutes=1)
BOX_METHOD_TIMEOUT = timedelta(minutes=25)


def flow_id(collection_id: str) -> str:
    return "digitization-" + sha256(collection_id.encode("utf-8")).hexdigest()


def progress_for(service: Service) -> Attribute[Progress]:
    return OCR_PROGRESS if service is Service.OCR else COLOR_PROGRESS


# dex:group group-id:start group-label:"Start digitization"
# dex:explanation text:"Start the OCR and color correction branches together."
class StartDigitization(Step[Collection]):
    def execute(self, context: Context, input: Collection) -> StepDecision:
        return go_to_many(
            StepMovement.of(AdmitBox, Box(input, Service.OCR)),
            StepMovement.of(AdmitBox, Box(input, Service.COLOR_CORRECTION)),
        )


# dex:group group-id:admit group-label:"Admit next box"
# dex:explanation text:"Wait one minute between boxes and check for stop before admitting work."
class AdmitBox(Step[Box]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STOP_REQUESTED.lock(),))

    def wait_for(self, context: Context, input: Box) -> Wait:
        if input.number == 1 or STOP_REQUESTED.get(context):
            return Wait.skip_immediately()
        if input.service is Service.OCR:
            return Wait.any_of(Timer.by_duration(COOLDOWN), OCR_STOP.for_one())
        return Wait.any_of(Timer.by_duration(COOLDOWN), COLOR_STOP.for_one())

    def execute(self, context: Context, input: Box) -> StepDecision:
        progress = progress_for(input.service)
        done = input.number - 1
        if done == input.collection.box_count:
            progress.set(context, Progress(done, "completed"))
            return graceful_complete()
        if STOP_REQUESTED.get(context):
            progress.set(context, Progress(done, "stopped", stopped_early=True))
            return graceful_complete()
        progress.set(context, Progress(done, "processing", active_box=input.number))
        return go_to(ProcessBox, input)


# dex:group group-id:process group-label:"Process box"
# dex:explanation text:"Process the admitted box with a stable reference and commit the completed count."
class ProcessBox(Step[Box]):
    def __init__(self, services: httpx.AsyncClient | None) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_durability=StepDurability.SYNC,
            execute_method_timeout=BOX_METHOD_TIMEOUT,
            heartbeat_timeout=BOX_METHOD_TIMEOUT,
            execute_retry=RetryPolicy(
                initial_interval=timedelta(seconds=2),
                maximum_interval=timedelta(minutes=1),
                maximum_attempts=8,
                total_duration=timedelta(hours=4),
            ),
        ).on_execute_failure_proceed_to(RecordBoxFailure)

    async def execute(self, context: AsyncContext, input: Box) -> StepDecision:
        if self.services is None:
            raise RuntimeError("Processing requires the configured services client")

        reference = f"{context.flow_id}/{input.service.value}/{input.number}"
        response = await self.services.post(
            f"/{input.service.value}/boxes",
            json={
                "reference": reference,
                "collection_id": input.collection.collection_id,
                "box_number": input.number,
            },
        )
        progress = progress_for(input.service)
        # The service rejected the request. A timeout response leaves the outcome uncertain.
        if 400 <= response.status_code < 500 and response.status_code != 408:
            progress.set(
                context,
                Progress(input.number - 1, "failed", error=f"Service HTTP {response.status_code}"),
            )
            return graceful_complete()
        response.raise_for_status()

        if input.number == input.collection.box_count:
            progress.set(context, Progress(input.number, "completed"))
            return graceful_complete()

        progress.set(context, Progress(input.number, "cooldown"))
        return go_to(AdmitBox, Box(input.collection, input.service, input.number + 1))


# dex:group group-id:failure group-label:"Record service failure"
# dex:explanation text:"Report exhausted retries for this branch so the other branch can finish."
class RecordBoxFailure(Step[Box]):
    def execute(self, context: Context, input: Box) -> StepDecision:
        failure = context.recovery_error
        error = failure.detail if failure is not None else "Box processing failed"
        progress_for(input.service).set(
            context, Progress(input.number - 1, "failed", error=error)
        )
        return graceful_complete()


class Digitization(Flow[Collection]):
    def __init__(self, services: httpx.AsyncClient | None = None) -> None:
        self.start = StartDigitization()
        self.admit = AdmitBox()
        self.process = ProcessBox(services)
        self.failure = RecordBoxFailure()

    def get_steps(self) -> StepList[Collection]:
        return StepList.start_step(self.start).other_steps(
            self.admit, self.process, self.failure
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            COLLECTION, OCR_PROGRESS, COLOR_PROGRESS, STOP_REQUESTED, OCR_STOP, COLOR_STOP
        )

    @rpc(lock_attributes=(STOP_REQUESTED.lock(),))
    def request_stop(self, context: Context) -> RPCResult[bool]:
        if not STOP_REQUESTED.get(context):
            STOP_REQUESTED.set(context, True)
            OCR_STOP.publish(context, True)
            COLOR_STOP.publish(context, True)
        return RPCResult(True)
