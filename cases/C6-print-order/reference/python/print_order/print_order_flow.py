"""PrintOrderFlow: render every photo of an order at the same time, then pack the order."""

from dataclasses import dataclass
from datetime import timedelta
from typing import Callable

from dex import (
    Context,
    Flow,
    Join,
    JoinRound,
    PersistenceSchema,
    RetryPolicy,
    Step,
    StepDecision,
    StepList,
    StepMovement,
    StepOptions,
    Wait,
    go_to_many,
    graceful_complete,
)

from print_order.render_service import Photo, RenderResult, RenderServiceClient


@dataclass(frozen=True)
class PrintOrder:
    order_number: str
    photos: list[Photo]


@dataclass(frozen=True)
class PhotoRenderJob:
    order_number: str
    photo: Photo
    round: JoinRound


@dataclass(frozen=True)
class PackingSummary:
    photo_count: int
    results: list[RenderResult]


def build_render_job(
    order_number: str, photo: Photo
) -> Callable[[JoinRound], StepMovement[PhotoRenderJob]]:
    return lambda join_round: StepMovement.of(
        RenderPhoto, PhotoRenderJob(order_number, photo, join_round)
    )


# dex:group group-id:render group-label:"Render"
# dex:explanation text:"Start one render per photo and the packing Step in one decision."
class StartRendering(Step[PrintOrder]):
    def __init__(self, photos_rendered: Join[RenderResult]) -> None:
        self.photos_rendered = photos_rendered

    def execute(self, context: Context, input: PrintOrder) -> StepDecision:
        return go_to_many(
            *self.photos_rendered.fork(
                context,
                [build_render_job(input.order_number, photo) for photo in input.photos],
                lambda join_round: StepMovement.of(PackOrder, join_round),
            )
        )


# dex:group group-id:render group-label:"Render"
# dex:explanation text:"Render one photo and report its result once."
class RenderPhoto(Step[PhotoRenderJob]):
    def __init__(self, photos_rendered: Join[RenderResult], renderer: RenderServiceClient) -> None:
        self.photos_rendered = photos_rendered
        self.renderer = renderer

    def get_step_options(self) -> StepOptions:
        # A failed render retries only this photo, for up to an hour.
        # A render can run silently for minutes, so the attempt budget covers it.
        return StepOptions(
            execute_method_timeout=timedelta(minutes=10),
            heartbeat_timeout=timedelta(minutes=10),
            execute_retry=RetryPolicy(
                initial_interval=timedelta(seconds=10),
                backoff_coefficient=2.0,
                maximum_interval=timedelta(minutes=5),
                total_duration=timedelta(hours=1),
            )
        )

    def execute(self, context: Context, input: PhotoRenderJob) -> StepDecision:
        result = self.renderer.render(input.order_number, input.photo)
        return self.photos_rendered.end_branch(context, input.round, result)


# dex:group group-id:pack group-label:"Pack"
# dex:explanation text:"Wait for every photo, then finish the order with the packing summary."
class PackOrder(Step[JoinRound]):
    def __init__(self, photos_rendered: Join[RenderResult]) -> None:
        self.photos_rendered = photos_rendered

    def wait_for(self, context: Context, input: JoinRound) -> Wait:
        return Wait.until(self.photos_rendered.for_all_branches(input))

    def execute(self, context: Context, input: JoinRound) -> StepDecision:
        results = list(self.photos_rendered.branch_results(context, input))
        return graceful_complete(PackingSummary(photo_count=len(results), results=results))


class PrintOrderFlow(Flow[PrintOrder]):
    photos_rendered = Join("photos-rendered", RenderResult)

    def __init__(self, renderer: RenderServiceClient) -> None:
        self.start_rendering = StartRendering(self.photos_rendered)
        self.render_photo = RenderPhoto(self.photos_rendered, renderer)
        self.pack_order = PackOrder(self.photos_rendered)

    def get_steps(self) -> StepList[PrintOrder]:
        return StepList.start_step(self.start_rendering).other_steps(
            self.render_photo, self.pack_order
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(self.photos_rendered)
