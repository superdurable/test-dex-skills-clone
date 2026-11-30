"""One durable Dex Flow per photo print order."""

import asyncio
from dataclasses import asdict, dataclass
from datetime import timedelta
from typing import Literal

import httpx
from dex import (
    AsyncContext,
    Attribute,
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
    force_fail,
    go_to_many,
    graceful_complete,
)


MAX_PHOTOS = 200


@dataclass(frozen=True)
class Photo:
    photo_id: str
    print_size: str
    paper_type: str

    def __post_init__(self) -> None:
        for name, value in asdict(self).items():
            if not isinstance(value, str) or not value.strip():
                raise ValueError(f"{name} must be a nonempty string")


@dataclass(frozen=True)
class PrintOrder:
    order_number: str
    photos: list[Photo]

    def __post_init__(self) -> None:
        if not isinstance(self.order_number, str) or not self.order_number.strip():
            raise ValueError("order_number must be a nonempty string")
        if not 1 <= len(self.photos) <= MAX_PHOTOS:
            raise ValueError(f"an order must contain 1 to {MAX_PHOTOS} photos")


@dataclass(frozen=True)
class RenderResult:
    photo_id: str
    rendered_file: str


@dataclass(frozen=True)
class PackingSummary:
    order_number: str
    photo_count: int
    render_results: list[RenderResult]


@dataclass(frozen=True)
class OrderState:
    status: Literal["rendering", "ready", "failed"]
    packing_summary: PackingSummary | None = None
    failed_photo_positions: list[int] | None = None


@dataclass(frozen=True)
class RenderInput:
    order_number: str
    position: int
    photo: Photo
    join_round: JoinRound


@dataclass(frozen=True)
class PhotoOutcome:
    position: int
    result: RenderResult | None


@dataclass(frozen=True)
class PackingInput:
    order_number: str
    join_round: JoinRound


ORDER_STATE = Attribute("order-state", OrderState)
PHOTO_OUTCOMES = Join("photo-outcomes", PhotoOutcome)


# dex:group group-id:render group-label:"Render photos"
# dex:explanation text:"Start a separate render branch for every photo line."
class StartRenders(Step[PrintOrder]):
    def execute(self, context: Context, input: PrintOrder) -> StepDecision:
        return go_to_many(
            *PHOTO_OUTCOMES.fork(
                context,
                [
                    lambda round, position=position, photo=photo: StepMovement.of(
                        RenderPhoto, RenderInput(input.order_number, position, photo, round)
                    )
                    for position, photo in enumerate(input.photos, start=1)
                ],
                lambda round: StepMovement.of(
                    PackOrder, PackingInput(input.order_number, round)
                ),
            )
        )


# dex:group group-id:render group-label:"Render photos"
# dex:explanation text:"Render one photo with its own retry policy."
class RenderPhoto(Step[RenderInput]):
    def __init__(self, renderer: httpx.AsyncClient) -> None:
        self.renderer = renderer

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=6),
            heartbeat_timeout=timedelta(minutes=6),
            execute_retry=RetryPolicy(
                total_duration=timedelta(hours=1),
                maximum_interval=timedelta(minutes=1),
            ),
        ).on_execute_failure_proceed_to(RecordRenderFailure)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: RenderInput
    ) -> StepDecision:
        # Bound the whole HTTP call, including response body reads.
        async with asyncio.timeout(315):
            response = await self.renderer.post(
                "/render/photos",
                json={"order_number": input.order_number, **asdict(input.photo)},
            )
            response.raise_for_status()
            body = response.json()
        photo_id = body["photo_id"]
        rendered_file = body["rendered_file"]
        if (
            photo_id != input.photo.photo_id
            or not isinstance(rendered_file, str)
            or not rendered_file
        ):
            raise ValueError("render service returned an invalid result")
        return PHOTO_OUTCOMES.end_branch(
            context,
            input.join_round,
            PhotoOutcome(input.position, RenderResult(photo_id, rendered_file)),
        )


# dex:group group-id:render group-label:"Render photos"
# dex:explanation text:"Report an exhausted render without interrupting the other photos."
class RecordRenderFailure(Step[RenderInput]):
    def execute(self, context: Context, input: RenderInput) -> StepDecision:
        return PHOTO_OUTCOMES.end_branch(
            context, input.join_round, PhotoOutcome(input.position, None)
        )


# dex:group group-id:pack group-label:"Pack order"
# dex:explanation text:"Wait for all photo outcomes and finish ready orders with a packing summary."
class PackOrder(Step[PackingInput]):
    def wait_for(self, context: Context, input: PackingInput) -> Wait:
        return Wait.until(PHOTO_OUTCOMES.for_all_branches(input.join_round))

    def execute(self, context: Context, input: PackingInput) -> StepDecision:
        outcomes = sorted(
            PHOTO_OUTCOMES.branch_results(context, input.join_round),
            key=lambda outcome: outcome.position,
        )
        if [outcome.position for outcome in outcomes] != list(
            range(1, input.join_round.branch_count + 1)
        ):
            ORDER_STATE.set(context, OrderState("failed"))
            return force_fail("Render outcomes did not match the submitted photo lines")

        failed = [outcome.position for outcome in outcomes if outcome.result is None]
        if failed:
            ORDER_STATE.set(context, OrderState("failed", failed_photo_positions=failed))
            return force_fail(f"Render failed for photo positions {failed}")

        results = [outcome.result for outcome in outcomes if outcome.result is not None]
        summary = PackingSummary(input.order_number, len(results), results)
        ORDER_STATE.set(context, OrderState("ready", packing_summary=summary))
        return graceful_complete(summary)


class PhotoPrintOrder(Flow[PrintOrder]):
    def __init__(self, renderer: httpx.AsyncClient) -> None:
        self.start_renders = StartRenders()
        self.render_photo = RenderPhoto(renderer)
        self.record_render_failure = RecordRenderFailure()
        self.pack_order = PackOrder()

    def get_steps(self) -> StepList[PrintOrder]:
        return StepList.start_step(self.start_renders).other_steps(
            self.render_photo, self.record_render_failure, self.pack_order
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(ORDER_STATE, PHOTO_OUTCOMES)
