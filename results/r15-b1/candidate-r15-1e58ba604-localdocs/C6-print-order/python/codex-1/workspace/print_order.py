import asyncio
from dataclasses import asdict, dataclass
from datetime import timedelta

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
    StepDurability,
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
                raise ValueError(f"{name} must be a non-empty string")


@dataclass(frozen=True)
class Order:
    order_number: str
    photos: list[Photo]

    def __post_init__(self) -> None:
        if not isinstance(self.order_number, str) or not self.order_number.strip():
            raise ValueError("order_number must be a non-empty string")
        if not isinstance(self.photos, list) or not 1 <= len(self.photos) <= MAX_PHOTOS:
            raise ValueError(f"photos must be a list with 1 to {MAX_PHOTOS} entries")
        if any(not isinstance(photo, Photo) for photo in self.photos):
            raise ValueError("each entry in photos must be a Photo")


@dataclass(frozen=True)
class RenderResult:
    photo_id: str
    rendered_file: str


@dataclass(frozen=True)
class PackingSummary:
    order_number: str
    photo_count: int
    results: list[RenderResult]


@dataclass(frozen=True)
class RenderWork:
    order_number: str
    line: int
    photo: Photo
    round: JoinRound


@dataclass(frozen=True)
class PackingWork:
    order_number: str
    round: JoinRound


@dataclass(frozen=True)
class PhotoOutcome:
    line: int
    result: RenderResult | None


PHOTO_OUTCOMES = Join("photo-outcomes", PhotoOutcome)
PACKING_SUMMARY = Attribute("packing-summary", PackingSummary)
FAILED_LINES = Attribute("failed-lines", list[int])


# dex:group group-id:render group-label:"Render photos"
# dex:explanation text:"Report the photo line whose render attempts failed."
class ReportRenderFailure(Step[RenderWork]):
    def execute(self, context: Context, input: RenderWork) -> StepDecision:
        return PHOTO_OUTCOMES.end_branch(context, input.round, PhotoOutcome(input.line, None))


# dex:group group-id:render group-label:"Render photos"
# dex:explanation text:"Render one photo line with its own retry policy."
class RenderPhoto(Step[RenderWork]):
    def __init__(self, service: httpx.AsyncClient) -> None:
        self.service = service

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=5, seconds=20),
            heartbeat_timeout=timedelta(minutes=5, seconds=20),
            execute_durability=StepDurability.SYNC,
            execute_retry=RetryPolicy(total_duration=timedelta(hours=1)),
        ).on_execute_failure_proceed_to(ReportRenderFailure)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: RenderWork
    ) -> StepDecision:
        async with asyncio.timeout(310):
            response = await self.service.post(
                "/render/photos",
                json={"order_number": input.order_number, **asdict(input.photo)},
            )
        response.raise_for_status()
        payload = response.json()
        if not isinstance(payload, dict) or payload.get("photo_id") != input.photo.photo_id:
            raise ValueError("render service returned a result for an unexpected photo")
        filename = payload.get("rendered_file")
        if not isinstance(filename, str) or not filename.strip():
            raise ValueError("render service returned no rendered file")
        result = RenderResult(input.photo.photo_id, filename)
        return PHOTO_OUTCOMES.end_branch(context, input.round, PhotoOutcome(input.line, result))


# dex:group group-id:packing group-label:"Pack order"
# dex:explanation text:"Wait for all photo lines and finish the order with its packing summary."
class PackOrder(Step[PackingWork]):
    def wait_for(self, context: Context, input: PackingWork) -> Wait:
        return Wait.until(PHOTO_OUTCOMES.for_all_branches(input.round))

    def execute(self, context: Context, input: PackingWork) -> StepDecision:
        outcomes = sorted(
            PHOTO_OUTCOMES.branch_results(context, input.round),
            key=lambda outcome: outcome.line,
        )
        if [outcome.line for outcome in outcomes] != list(range(1, input.round.branch_count + 1)):
            return force_fail("Expected one outcome for every order line")

        results = []
        failed_lines = []
        for outcome in outcomes:
            if outcome.result is None:
                failed_lines.append(outcome.line)
            else:
                results.append(outcome.result)
        if failed_lines:
            FAILED_LINES.set(context, failed_lines)
            return force_fail("Rendering failed for one or more order lines")

        summary = PackingSummary(input.order_number, len(results), results)
        PACKING_SUMMARY.set(context, summary)
        return graceful_complete(summary)


# dex:group group-id:dispatch group-label:"Accept order"
# dex:explanation text:"Start all renders and the packing wait in a single Dex decision."
class DispatchOrder(Step[Order]):
    def execute(self, context: Context, input: Order) -> StepDecision:
        return go_to_many(
            *PHOTO_OUTCOMES.fork(
                context,
                [
                    lambda round, line=line, photo=photo: StepMovement.of(
                        RenderPhoto, RenderWork(input.order_number, line, photo, round)
                    )
                    for line, photo in enumerate(input.photos, start=1)
                ],
                lambda round: StepMovement.of(PackOrder, PackingWork(input.order_number, round)),
            )
        )


class PrintOrderFlow(Flow[Order]):
    def __init__(self, service: httpx.AsyncClient) -> None:
        self.dispatch = DispatchOrder()
        self.render = RenderPhoto(service)
        self.render_failure = ReportRenderFailure()
        self.pack = PackOrder()

    def get_steps(self) -> StepList[Order]:
        return StepList.start_step(self.dispatch).other_steps(
            self.render, self.render_failure, self.pack
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(PHOTO_OUTCOMES, PACKING_SUMMARY, FAILED_LINES)
