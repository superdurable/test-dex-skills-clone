"""Durable rendering and packing for one photo print order."""

import asyncio
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from hashlib import sha256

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
RENDER_WINDOW = timedelta(hours=1)
REQUEST_TIMEOUT = timedelta(minutes=5, seconds=10)
ATTEMPT_TIMEOUT = timedelta(minutes=5, seconds=30)


def require_text(value: str, field: str) -> None:
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{field} must be a nonempty string")


@dataclass(frozen=True)
class Photo:
    photo_id: str
    print_size: str
    paper_type: str

    def __post_init__(self) -> None:
        require_text(self.photo_id, "photo_id")
        require_text(self.print_size, "print_size")
        require_text(self.paper_type, "paper_type")


@dataclass(frozen=True)
class PrintOrderRequest:
    order_number: str
    photos: list[Photo]

    def __post_init__(self) -> None:
        require_text(self.order_number, "order_number")
        if not isinstance(self.photos, list) or not 1 <= len(self.photos) <= MAX_PHOTOS:
            raise ValueError(f"photos must be a list with 1 to {MAX_PHOTOS} entries")
        if not all(isinstance(photo, Photo) for photo in self.photos):
            raise ValueError("each entry in photos must be a photo")


@dataclass(frozen=True)
class RenderResult:
    photo_id: str
    rendered_file: str


@dataclass(frozen=True)
class PackingSummary:
    photo_count: int
    render_results: list[RenderResult]


@dataclass(frozen=True)
class OrderState:
    status: str
    packing_summary: PackingSummary | None = None
    failed_photo_ids: list[str] | None = None


@dataclass(frozen=True)
class RenderJob:
    order_number: str
    position: int
    photo: Photo
    round: JoinRound


@dataclass(frozen=True)
class BranchResult:
    position: int
    photo_id: str
    render: RenderResult | None


ORDER_STATE = Attribute("order-state", OrderState)
RENDERS = Join("renders", BranchResult)


def render_branch(
    order_number: str, position: int, photo: Photo
) -> Callable[[JoinRound], StepMovement[RenderJob]]:
    return lambda round: StepMovement.of(RenderPhoto, RenderJob(order_number, position, photo, round))


# dex:group group-id:dispatch group-label:"Dispatch"
# dex:explanation text:"Start one render Step for each order line and one Step to await the results."
class DispatchOrder(Step[PrintOrderRequest]):
    def execute(self, context: Context, input: PrintOrderRequest) -> StepDecision:
        ORDER_STATE.set(context, OrderState("rendering"))
        return go_to_many(
            *RENDERS.fork(
                context,
                [
                    render_branch(input.order_number, position, photo)
                    for position, photo in enumerate(input.photos)
                ],
                lambda round: StepMovement.of(PackOrder, round),
            )
        )


# dex:group group-id:render group-label:"Render"
# dex:explanation text:"Render one photo and report its result to the packing Step."
class RenderPhoto(Step[RenderJob]):
    def __init__(self, service: httpx.AsyncClient | None) -> None:
        self.service = service

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=ATTEMPT_TIMEOUT,
            heartbeat_timeout=ATTEMPT_TIMEOUT,
            execute_retry=RetryPolicy(
                initial_interval=timedelta(seconds=1),
                maximum_interval=timedelta(minutes=1),
                total_duration=RENDER_WINDOW,
            ),
        ).on_execute_failure_proceed_to(ReportRenderFailure)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: RenderJob
    ) -> StepDecision:
        if self.service is None:
            raise RuntimeError("RenderPhoto requires a configured render client")

        photo = input.photo
        deadline = context.flow_started_at + RENDER_WINDOW
        remaining = (deadline - datetime.now(timezone.utc)).total_seconds()
        if remaining <= 0:
            return RENDERS.end_branch(
                context, input.round, BranchResult(input.position, photo.photo_id, None)
            )

        # Dex may repeat an attempt after a lost response or commit.
        key = sha256(f"{context.flow_id}:{input.position}".encode()).hexdigest()
        async with asyncio.timeout(min(remaining, REQUEST_TIMEOUT.total_seconds())):
            response = await self.service.post(
                "/render/photos",
                headers={"Idempotency-Key": key},
                json={
                    "order_number": input.order_number,
                    "photo_id": photo.photo_id,
                    "print_size": photo.print_size,
                    "paper_type": photo.paper_type,
                },
            )
            response.raise_for_status()
            body = response.json()

        if body["photo_id"] != photo.photo_id:
            raise ValueError("render service returned a different photo_id")
        require_text(body["rendered_file"], "rendered_file")
        result = RenderResult(photo.photo_id, body["rendered_file"])
        return RENDERS.end_branch(
            context, input.round, BranchResult(input.position, photo.photo_id, result)
        )


# dex:group group-id:render group-label:"Render"
# dex:explanation text:"Report a photo whose render retries ran out so the order can resolve."
class ReportRenderFailure(Step[RenderJob]):
    def execute(self, context: Context, input: RenderJob) -> StepDecision:
        return RENDERS.end_branch(
            context, input.round, BranchResult(input.position, input.photo.photo_id, None)
        )


# dex:group group-id:pack group-label:"Pack"
# dex:explanation text:"Wait for every photo and finish the order with its packing summary."
class PackOrder(Step[JoinRound]):
    def wait_for(self, context: Context, input: JoinRound) -> Wait:
        return Wait.until(RENDERS.for_all_branches(input))

    def execute(self, context: Context, input: JoinRound) -> StepDecision:
        reports = sorted(RENDERS.branch_results(context, input), key=lambda report: report.position)
        if [report.position for report in reports] != list(range(input.branch_count)):
            ORDER_STATE.set(context, OrderState("failed"))
            return force_fail("Expected one render report for every order line")

        results = []
        failed_photo_ids = []
        for report in reports:
            if report.render is None:
                failed_photo_ids.append(report.photo_id)
            else:
                results.append(report.render)

        if failed_photo_ids:
            ORDER_STATE.set(context, OrderState("failed", failed_photo_ids=failed_photo_ids))
            return force_fail("One or more photos could not be rendered within the retry window")

        summary = PackingSummary(photo_count=input.branch_count, render_results=results)
        ORDER_STATE.set(context, OrderState("ready", packing_summary=summary))
        return graceful_complete(summary)


class PrintOrder(Flow[PrintOrderRequest]):
    def __init__(self, service: httpx.AsyncClient | None = None) -> None:
        self.dispatch = DispatchOrder()
        self.render = RenderPhoto(service)
        self.report_failure = ReportRenderFailure()
        self.pack = PackOrder()

    def get_steps(self) -> StepList[PrintOrderRequest]:
        return StepList.start_step(self.dispatch).other_steps(
            self.render, self.report_failure, self.pack
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(ORDER_STATE, RENDERS)
