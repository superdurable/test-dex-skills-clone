"""Durable photo order: one independently retried branch per order line."""
from dataclasses import dataclass
from datetime import timedelta
from typing import Callable

from dex import (AsyncContext, Attribute, Context, Flow, Join, JoinRound,
                 PersistenceSchema, RetryPolicy, Step, StepDecision, StepList,
                 StepMovement, StepOptions, Wait, dead_end, go_to_many,
                 graceful_complete)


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
    line: int
    photo: Photo
    result: str


@dataclass(frozen=True)
class PackingSummary:
    photo_count: int
    photos: list[RenderedPhoto]


@dataclass(frozen=True)
class RenderWork:
    line: int
    photo: Photo
    round: JoinRound


STATUS = Attribute("status", str)
SUMMARY = Attribute("packing-summary", PackingSummary)


async def render_photo(photo: Photo, idempotency_key: str) -> str:
    """Fixed stand-in; a real service must honor the stable key across retries."""
    return f"rendered:{photo.photo_id}:{photo.print_size}:{photo.paper_type}"


def render_branch(line: int, photo: Photo) -> Callable[[JoinRound], StepMovement[RenderWork]]:
    return lambda round: StepMovement.of(RenderPhoto, RenderWork(line, photo, round))


# dex:group group-id:render group-label:"Render photos"
# dex:explanation text:"Render one photo independently and contribute its result to the join."
class RenderPhoto(Step[RenderWork]):
    def __init__(self, completed: Join[RenderedPhoto]) -> None:
        self.completed = completed

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=15),
            heartbeat_timeout=timedelta(minutes=15),
            execute_retry=RetryPolicy(initial_interval=timedelta(seconds=5),
                                      backoff_coefficient=2,
                                      maximum_interval=timedelta(minutes=1),
                                      total_duration=timedelta(hours=1)),
        ).on_execute_failure_proceed_to(RenderExhausted)

    async def execute(self, context: AsyncContext, input: RenderWork) -> StepDecision:  # type: ignore[override]
        import asyncio
        key = f"{context.flow_id}:photo:{input.line}"
        result = await asyncio.wait_for(render_photo(input.photo, key), timeout=14 * 60)
        return self.completed.end_branch(context, input.round, RenderedPhoto(input.line, input.photo, result))


# dex:group group-id:render group-label:"Render photos"
# dex:explanation text:"Keep the order unready when this photo exhausts its retries."
class RenderExhausted(Step[RenderWork]):
    def execute(self, context: Context, input: RenderWork) -> StepDecision:
        return dead_end()


# dex:group group-id:packing group-label:"Packing"
# dex:explanation text:"Wait for every photo, then save and return the packing summary."
class PackOrder(Step[JoinRound]):
    def __init__(self, completed: Join[RenderedPhoto]) -> None:
        self.completed = completed

    def wait_for(self, context: Context, input: JoinRound) -> Wait:
        return Wait.until(self.completed.for_all_branches(input))

    def execute(self, context: Context, input: JoinRound) -> StepDecision:
        photos = sorted(self.completed.branch_results(context, input), key=lambda item: item.line)
        summary = PackingSummary(len(photos), photos)
        SUMMARY.set(context, summary)
        STATUS.set(context, "ready")
        return graceful_complete(summary)


# dex:group group-id:setup group-label:"Start order"
# dex:explanation text:"Mark the order rendering and start all photo branches and their join."
class StartOrder(Step[Order]):
    def __init__(self, completed: Join[RenderedPhoto]) -> None:
        self.completed = completed

    def execute(self, context: Context, input: Order) -> StepDecision:
        if not 1 <= len(input.photos) <= 200:
            raise ValueError("an order must have between 1 and 200 photos")
        STATUS.set(context, "rendering")
        return go_to_many(*self.completed.fork(
            context,
            [render_branch(i, photo) for i, photo in enumerate(input.photos)],
            lambda round: StepMovement.of(PackOrder, round),
        ))


class PhotoOrder(Flow[Order]):
    completed = Join("photo-renders", RenderedPhoto)

    def __init__(self) -> None:
        self.start = StartOrder(self.completed)
        self.render = RenderPhoto(self.completed)
        self.exhausted = RenderExhausted()
        self.pack = PackOrder(self.completed)

    def get_steps(self) -> StepList[Order]:
        return StepList.start_step(self.start).other_steps(self.render, self.exhausted, self.pack)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATUS, SUMMARY, self.completed)
