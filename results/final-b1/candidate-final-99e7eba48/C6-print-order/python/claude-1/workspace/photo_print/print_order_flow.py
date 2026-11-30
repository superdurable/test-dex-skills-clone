from dataclasses import dataclass, field
from datetime import timedelta

from dex import (
    Attribute, Context, Flow, Join, JoinRound, PersistenceSchema, Step, StepDecision,
    StepList, StepMovement, StepOptions, RetryPolicy, Wait, StepDurability,
    force_fail, go_to_many, graceful_complete,
)

from .render_service import RenderService

MIN_PHOTOS = 1
MAX_PHOTOS = 200
RENDER_ATTEMPT_TIMEOUT = timedelta(minutes=10)
RENDER_RETRY_WINDOW = timedelta(hours=1)

STATUS_RENDERING = "rendering"
STATUS_READY = "ready"
STATUS_FAILED = "failed"


@dataclass(frozen=True)
class OrderPhoto:
    photo_id: str
    print_size: str
    paper_type: str


@dataclass(frozen=True)
class PrintOrder:
    order_id: str
    photos: list[OrderPhoto] = field(default_factory=list)


@dataclass(frozen=True)
class PhotoRenderRequest:
    order_id: str
    photo_index: int  # position in the order; identifies this photo even if an ID is repeated
    photo: OrderPhoto
    join_round: JoinRound


@dataclass(frozen=True)
class PhotoRenderResult:
    photo_index: int
    photo_id: str
    print_size: str
    paper_type: str
    status: str
    file_ref: str


@dataclass(frozen=True)
class PackingSummary:
    order_id: str
    photo_count: int
    results: list[PhotoRenderResult] = field(default_factory=list)


@dataclass(frozen=True)
class PackOrderRequest:
    order_id: str
    join_round: JoinRound


ORDER_STATUS = Attribute("order-status", str)
PACKING_SUMMARY = Attribute("packing-summary", PackingSummary)
PHOTO_RENDERED = Join("photo-rendered", PhotoRenderResult)


# dex:group group-id:intake group-label:"Intake"
# dex:explanation text:"Validate the order, mark it rendering and start one render per photo."
class ReceivePrintOrder(Step[PrintOrder]):
    def execute(self, context: Context, input: PrintOrder) -> StepDecision:
        if not MIN_PHOTOS <= len(input.photos) <= MAX_PHOTOS:
            ORDER_STATUS.set(context, STATUS_FAILED)
            return force_fail(f"an order needs {MIN_PHOTOS}-{MAX_PHOTOS} photos, got {len(input.photos)}")
        ORDER_STATUS.set(context, STATUS_RENDERING)
        return go_to_many(*PHOTO_RENDERED.fork(
            context,
            [
                (lambda round, i=i, p=p: StepMovement.of(
                    RenderPhoto, PhotoRenderRequest(input.order_id, i, p, round)))
                for i, p in enumerate(input.photos)
            ],
            lambda round: StepMovement.of(PackOrder, PackOrderRequest(input.order_id, round)),
        ))


# dex:group group-id:render group-label:"Render"
# dex:explanation text:"Render one photo; retried alone for up to an hour, then reports its result."
class RenderPhoto(Step[PhotoRenderRequest]):
    def __init__(self, service: RenderService) -> None:
        self._service = service

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=RENDER_ATTEMPT_TIMEOUT,
            heartbeat_timeout=RENDER_ATTEMPT_TIMEOUT,
            execute_retry=RetryPolicy(
                initial_interval=timedelta(seconds=10),
                backoff_coefficient=2.0,
                maximum_interval=timedelta(minutes=5),
                maximum_attempts=30,
                total_duration=RENDER_RETRY_WINDOW,
            ),
            execute_durability=StepDurability.SYNC,
        ).on_execute_failure_proceed_to(AbandonOrderAfterRenderFailure)

    def execute(self, context: Context, input: PhotoRenderRequest) -> StepDecision:
        # Stable across retries: same photo line of the same Flow run.
        key = f"{context.flow_id}/{input.photo_index}"
        out = self._service.render_photo(key, input.photo.photo_id, input.photo.print_size, input.photo.paper_type)
        result = PhotoRenderResult(
            input.photo_index, input.photo.photo_id, input.photo.print_size,
            input.photo.paper_type, out.status, out.file_ref,
        )
        return PHOTO_RENDERED.end_branch(context, input.join_round, result)


# dex:group group-id:render group-label:"Render"
# dex:explanation text:"A photo exhausted its retries: mark the order failed so it never reads as ready."
class AbandonOrderAfterRenderFailure(Step[PhotoRenderRequest]):
    def execute(self, context: Context, input: PhotoRenderRequest) -> StepDecision:
        ORDER_STATUS.set(context, STATUS_FAILED)
        return force_fail(f"photo {input.photo.photo_id} (line {input.photo_index}) could not be rendered")


# dex:group group-id:packing group-label:"Packing"
# dex:explanation text:"Once every photo is rendered, build the packing summary and finish the order."
class PackOrder(Step[PackOrderRequest]):
    def wait_for(self, context: Context, input: PackOrderRequest) -> Wait:
        return Wait.until(PHOTO_RENDERED.for_all_branches(input.join_round))

    def execute(self, context: Context, input: PackOrderRequest) -> StepDecision:
        by_index = {r.photo_index: r for r in PHOTO_RENDERED.branch_results(context, input.join_round)}
        results = [by_index[i] for i in sorted(by_index)]  # one entry per photo line
        summary = PackingSummary(input.order_id, len(results), results)
        PACKING_SUMMARY.set(context, summary)
        ORDER_STATUS.set(context, STATUS_READY)
        return graceful_complete(summary)


class PrintOrderFlow(Flow[PrintOrder]):
    def __init__(self, render_service: RenderService) -> None:
        self.receive_print_order = ReceivePrintOrder()
        self.render_photo = RenderPhoto(render_service)
        self.abandon_order = AbandonOrderAfterRenderFailure()
        self.pack_order = PackOrder()

    def get_steps(self) -> StepList[PrintOrder]:
        return StepList.start_step(self.receive_print_order).other_steps(
            self.render_photo, self.abandon_order, self.pack_order)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(ORDER_STATUS, PACKING_SUMMARY, PHOTO_RENDERED)
