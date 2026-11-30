from dataclasses import dataclass
from datetime import timedelta
from typing import Callable

from dex import (
    AsyncContext, Attribute, Context, Flow, Join, JoinRound, PersistenceSchema,
    RetryPolicy, Step, StepDecision, StepList, StepMovement, StepOptions, Wait,
    force_fail, go_to_many, graceful_complete,
)

from print_shop.render_service import PhotoSpec, render_photo

MAX_PHOTOS = 200
RENDER_ATTEMPT_TIMEOUT = timedelta(minutes=15)  # a render takes a few minutes
RENDER_RETRY_BUDGET = timedelta(hours=1)  # failed renders are retried for up to an hour

STATUS_RENDERING = "rendering"
STATUS_READY = "ready"
STATUS_FAILED = "failed"


@dataclass(frozen=True)
class PrintOrder:
    order_id: str
    photos: list[PhotoSpec]


@dataclass(frozen=True)
class PhotoRender:
    position: int
    photo_id: str
    print_size: str
    paper_type: str
    rendered_file: str


@dataclass(frozen=True)
class PackingSummary:
    order_id: str
    photo_count: int
    renders: list[PhotoRender]


@dataclass(frozen=True)
class RenderTask:
    position: int
    photo: PhotoSpec
    round: JoinRound


ORDER_STATUS = Attribute("order-status", str)
PACKING_SUMMARY = Attribute("packing-summary", PackingSummary)


def _render_branch(position: int, photo: PhotoSpec) -> Callable[[JoinRound], StepMovement[RenderTask]]:
    return lambda join_round: StepMovement.of(RenderPhoto, RenderTask(position, photo, join_round))


# dex:group group-id:start group-label:"Start"
# dex:explanation text:"Accept the order, mark it rendering, and start one render per photo."
class StartRendering(Step[PrintOrder]):
    def __init__(self, rendered: Join[PhotoRender]) -> None:
        self.rendered = rendered

    def execute(self, context: Context, input: PrintOrder) -> StepDecision:
        if not 1 <= len(input.photos) <= MAX_PHOTOS:
            ORDER_STATUS.set(context, STATUS_FAILED)
            return force_fail(f"an order needs 1 to {MAX_PHOTOS} photos, got {len(input.photos)}")
        ORDER_STATUS.set(context, STATUS_RENDERING)
        return go_to_many(
            *self.rendered.fork(
                context,
                [_render_branch(i, p) for i, p in enumerate(input.photos)],
                lambda join_round: StepMovement.of(
                    PackOrder, PackInput(input.order_id, len(input.photos), join_round)
                ),
            )
        )


# dex:group group-id:render group-label:"Render"
# dex:explanation text:"Render one photo; only this photo is retried when the render fails."
class RenderPhoto(Step[RenderTask]):
    def __init__(self, rendered: Join[PhotoRender]) -> None:
        self.rendered = rendered

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=RENDER_ATTEMPT_TIMEOUT,
            execute_retry=RetryPolicy(
                initial_interval=timedelta(seconds=5),
                backoff_coefficient=2.0,
                maximum_interval=timedelta(minutes=5),
                total_duration=RENDER_RETRY_BUDGET,
            ),
        ).on_execute_failure_proceed_to(RenderGaveUp)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: RenderTask
    ) -> StepDecision:
        # The fake service is synchronous and instant; a real client would be async I/O.
        rendered_file = render_photo(input.photo)
        return self.rendered.end_branch(
            context,
            input.round,
            PhotoRender(
                input.position,
                input.photo.photo_id,
                input.photo.print_size,
                input.photo.paper_type,
                rendered_file,
            ),
        )


# dex:group group-id:render group-label:"Render"
# dex:explanation text:"A photo could not be rendered within the retry hour; the order fails."
class RenderGaveUp(Step[RenderTask]):
    def execute(self, context: Context, input: RenderTask) -> StepDecision:
        ORDER_STATUS.set(context, STATUS_FAILED)
        return force_fail(f"photo {input.photo.photo_id} could not be rendered")


@dataclass(frozen=True)
class PackInput:
    order_id: str
    photo_count: int
    round: JoinRound


# dex:group group-id:pack group-label:"Pack"
# dex:explanation text:"When every photo is rendered, build the packing summary and finish the order."
class PackOrder(Step[PackInput]):
    def __init__(self, rendered: Join[PhotoRender]) -> None:
        self.rendered = rendered

    def wait_for(self, context: Context, input: PackInput) -> Wait:
        return Wait.until(self.rendered.for_all_branches(input.round))

    def execute(self, context: Context, input: PackInput) -> StepDecision:
        renders = sorted(self.rendered.branch_results(context, input.round), key=lambda r: r.position)
        summary = PackingSummary(input.order_id, len(renders), renders)
        PACKING_SUMMARY.set(context, summary)
        ORDER_STATUS.set(context, STATUS_READY)
        return graceful_complete(summary)


class PrintOrderFlow(Flow[PrintOrder]):
    rendered = Join("photo-rendered", PhotoRender)

    def __init__(self) -> None:
        self.start = StartRendering(self.rendered)
        self.render = RenderPhoto(self.rendered)
        self.gave_up = RenderGaveUp()
        self.pack = PackOrder(self.rendered)

    def get_steps(self) -> StepList[PrintOrder]:
        return StepList.start_step(self.start).other_steps(self.render, self.gave_up, self.pack)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(ORDER_STATUS, PACKING_SUMMARY, self.rendered)
