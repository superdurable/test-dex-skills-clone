from dataclasses import dataclass
from datetime import timedelta
from typing import Awaitable, Callable

from dex import (AsyncContext, Attribute, Context, Flow, Join, JoinRound,
                 PersistenceSchema, RetryPolicy, Step, StepDecision, StepList,
                 StepMovement, StepOptions, Wait, go_to_many, graceful_complete)


@dataclass(frozen=True)
class Photo:
    photo_id: str
    print_size: str
    paper_type: str


@dataclass(frozen=True)
class Order:
    photos: list[Photo]


@dataclass(frozen=True)
class RenderedPhoto:
    position: int
    photo: Photo
    result: str
    succeeded: bool


@dataclass(frozen=True)
class PackingSummary:
    photo_count: int
    photos: list[RenderedPhoto]


@dataclass(frozen=True)
class RenderInput:
    position: int
    photo: Photo
    round: JoinRound


STATUS = Attribute('order-status', str)
SUMMARY = Attribute('packing-summary', PackingSummary)
RenderService = Callable[[str, Photo], Awaitable[str]]


async def render_photo(idempotency_key: str, photo: Photo) -> str:
    """Fixed stand-in. A real service must honor this stable idempotency key."""
    return f'rendered:{photo.photo_id}:{photo.print_size}:{photo.paper_type}'


# dex:group group-id:render group-label:"Render"
# dex:explanation text:"Render one photo with an independent retry budget."
class RenderPhoto(Step[RenderInput]):
    def __init__(self, join: Join[RenderedPhoto], render: RenderService) -> None:
        self.join, self.render = join, render

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=10),
            execute_retry=RetryPolicy(initial_interval=timedelta(seconds=5),
                                      maximum_interval=timedelta(minutes=1),
                                      backoff_coefficient=2,
                                      total_duration=timedelta(hours=1)),
        ).on_execute_failure_proceed_to(RenderFailed)

    async def execute(self, context: AsyncContext, input: RenderInput) -> StepDecision:  # type: ignore[override]
        result = await self.render(f'{context.flow_id}:photo:{input.position}', input.photo)
        return self.join.end_branch(context, input.round,
                                    RenderedPhoto(input.position, input.photo, result, True))


# dex:group group-id:render group-label:"Render"
# dex:explanation text:"Record a photo whose render retry budget was exhausted."
class RenderFailed(Step[RenderInput]):
    def __init__(self, join: Join[RenderedPhoto]) -> None:
        self.join = join

    def execute(self, context: Context, input: RenderInput) -> StepDecision:
        return self.join.end_branch(context, input.round,
                                    RenderedPhoto(input.position, input.photo, 'render failed', False))


# dex:group group-id:packing group-label:"Packing"
# dex:explanation text:"Wait for every photo and finish only when all renders succeeded."
class PackOrder(Step[JoinRound]):
    def __init__(self, join: Join[RenderedPhoto]) -> None:
        self.join = join

    def wait_for(self, context: Context, input: JoinRound) -> Wait:
        return Wait.until(self.join.for_all_branches(input))

    def execute(self, context: Context, input: JoinRound) -> StepDecision:
        photos = sorted(self.join.branch_results(context, input), key=lambda photo: photo.position)
        if not all(photo.succeeded for photo in photos):
            STATUS.set(context, 'failed')
            return graceful_complete('render failed')
        summary = PackingSummary(len(photos), photos)
        SUMMARY.set(context, summary)
        STATUS.set(context, 'ready')
        return graceful_complete(summary)


# dex:group group-id:setup group-label:"Setup"
# dex:explanation text:"Start a render for each photo and the packing join."
class StartRendering(Step[Order]):
    def __init__(self, join: Join[RenderedPhoto]) -> None:
        self.join = join

    def execute(self, context: Context, input: Order) -> StepDecision:
        if not 1 <= len(input.photos) <= 200:
            raise ValueError('an order must contain 1 to 200 photos')
        builders = [self._builder(i, photo) for i, photo in enumerate(input.photos)]
        return go_to_many(*self.join.fork(context, builders,
                          lambda round: StepMovement.of(PackOrder, round)))

    @staticmethod
    def _builder(position: int, photo: Photo):
        return lambda round: StepMovement.of(RenderPhoto, RenderInput(position, photo, round))


class PhotoOrder(Flow[Order]):
    def __init__(self, render: RenderService = render_photo) -> None:
        self.join = Join('render-results', RenderedPhoto)
        self.start = StartRendering(self.join)
        self.render = RenderPhoto(self.join, render)
        self.failed = RenderFailed(self.join)
        self.pack = PackOrder(self.join)

    def get_steps(self) -> StepList[Order]:
        return StepList.start_step(self.start).other_steps(self.render, self.failed, self.pack)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATUS, SUMMARY, self.join)
