from dataclasses import dataclass
from datetime import timedelta
from typing import Callable

from dex import (AsyncContext, Attribute, Context, Flow, Join, JoinRound,
                 PersistenceSchema, RetryPolicy, Step, StepDecision, StepList,
                 StepMovement, StepOptions, Wait, go_to_many, graceful_complete,
                 force_fail)


@dataclass(frozen=True)
class Photo:
    photo_id: str
    print_size: str
    paper_type: str


@dataclass(frozen=True)
class Order:
    order_id: str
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
class RenderInput:
    order_id: str
    line: int
    photo: Photo
    round: JoinRound


STATUS = Attribute("status", str)
SUMMARY = Attribute("packing-summary", PackingSummary)


async def render_photo(photo: Photo, idempotency_key: str) -> str:
    """Stand-in for the render service; a real service must honor the key."""
    return f"rendered:{photo.photo_id}:{photo.print_size}:{photo.paper_type}"


def branch(order: Order, line: int) -> Callable[[JoinRound], StepMovement[RenderInput]]:
    return lambda round: StepMovement.of(RenderPhoto, RenderInput(order.order_id, line, order.photos[line], round))


# dex:group group-id:render group-label:"Render photos"
# dex:explanation text:"Render one photo independently, retrying failures."
class RenderPhoto(Step[RenderInput]):
    def __init__(self, completed: Join[RenderedPhoto]) -> None:
        self.completed = completed

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(minutes=10),
                           heartbeat_timeout=timedelta(minutes=10),
                           execute_retry=RetryPolicy(total_duration=timedelta(hours=1)))

    async def execute(self, context: AsyncContext, input: RenderInput) -> StepDecision:  # type: ignore[override]
        result = await render_photo(input.photo, f"{input.order_id}:{input.line}")
        return self.completed.end_branch(context, input.round, RenderedPhoto(input.line, input.photo, result))


# dex:group group-id:pack group-label:"Pack order"
# dex:explanation text:"Wait for every photo and save the packing summary."
class PackOrder(Step[JoinRound]):
    def __init__(self, completed: Join[RenderedPhoto]) -> None:
        self.completed = completed

    def wait_for(self, context: Context, input: JoinRound) -> Wait:
        return Wait.until(self.completed.for_all_branches(input))

    def execute(self, context: Context, input: JoinRound) -> StepDecision:
        results = sorted(self.completed.branch_results(context, input), key=lambda result: result.line)
        summary = PackingSummary(len(results), results)
        SUMMARY.set(context, summary)
        STATUS.set(context, "ready")
        return graceful_complete(summary)


# dex:group group-id:order group-label:"Accept order"
# dex:explanation text:"Validate the order and start its photo renders together."
class AcceptOrder(Step[Order]):
    def __init__(self, completed: Join[RenderedPhoto]) -> None:
        self.completed = completed

    def execute(self, context: Context, input: Order) -> StepDecision:
        if not input.order_id or not 1 <= len(input.photos) <= 200 or any(
            not p.photo_id or not p.print_size or not p.paper_type for p in input.photos
        ):
            return force_fail("Order must have an ID and 1 to 200 complete photo lines")
        STATUS.set(context, "rendering")
        return go_to_many(*self.completed.fork(
            context, [branch(input, i) for i in range(len(input.photos))],
            lambda round: StepMovement.of(PackOrder, round)))


class PhotoOrderFlow(Flow[Order]):
    completed = Join("rendered-photos", RenderedPhoto)

    def __init__(self) -> None:
        self.accept = AcceptOrder(self.completed)
        self.render = RenderPhoto(self.completed)
        self.pack = PackOrder(self.completed)

    def get_steps(self) -> StepList[Order]:
        return StepList.start_step(self.accept).other_steps(self.render, self.pack)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATUS, SUMMARY, self.completed)
