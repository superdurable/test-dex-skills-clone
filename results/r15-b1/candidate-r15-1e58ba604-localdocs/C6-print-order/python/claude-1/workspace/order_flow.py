"""Print order process: render every photo in parallel, then pack."""
import os
from dataclasses import dataclass
from datetime import timedelta
from typing import Callable

import httpx

from dex import (
    AsyncContext, Attribute, Context, Flow, Join, JoinRound, PersistenceSchema,
    RetryPolicy, Step, StepDecision, StepList, StepMovement, StepOptions, Wait,
    force_fail, go_to_many, graceful_complete,
)


@dataclass(frozen=True)
class Photo:
    photo_id: str
    print_size: str
    paper_type: str


@dataclass(frozen=True)
class OrderInput:
    order_number: str
    photos: list[Photo]


@dataclass(frozen=True)
class RenderJob:
    order_number: str
    index: int
    photo: Photo
    round: JoinRound


@dataclass(frozen=True)
class RenderResult:
    index: int
    photo_id: str
    rendered_file: str


@dataclass(frozen=True)
class PackingSummary:
    order_number: str
    photo_count: int
    renders: list[RenderResult]


ORDER_STATUS = Attribute("order-status", str)  # "rendering" | "ready" | "failed"
PACKING_SUMMARY = Attribute("packing-summary", PackingSummary)

RENDER_CALL_TIMEOUT = timedelta(minutes=5, seconds=30)  # service answers within 5 min


def _render_url() -> str:
    return os.environ["DEX_TEST_SERVICES_URL"].rstrip("/") + "/render/photos"


# dex:group group-id:render group-label:"Render"
# dex:explanation text:"Render one photo; retried alone for up to an hour."
class RenderPhoto(Step[RenderJob]):
    def __init__(self, rendered: Join[RenderResult]) -> None:
        self.rendered = rendered

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=RENDER_CALL_TIMEOUT + timedelta(seconds=30),
            heartbeat_timeout=RENDER_CALL_TIMEOUT + timedelta(seconds=30),
            execute_retry=RetryPolicy(total_duration=timedelta(hours=1)),
        ).on_execute_failure_proceed_to(RenderFailed)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: RenderJob
    ) -> StepDecision:
        # Rendering is a pure function of the photo, so a repeat is harmless.
        async with httpx.AsyncClient(timeout=RENDER_CALL_TIMEOUT.total_seconds()) as http:
            resp = await http.post(_render_url(), json={
                "order_number": input.order_number,
                "photo_id": input.photo.photo_id,
                "print_size": input.photo.print_size,
                "paper_type": input.photo.paper_type,
            })
            resp.raise_for_status()
            body = resp.json()
        result = RenderResult(input.index, input.photo.photo_id, body["rendered_file"])
        return self.rendered.end_branch(context, input.round, result)


# dex:group group-id:render group-label:"Render"
# dex:explanation text:"A photo could not be rendered within an hour: the order fails."
class RenderFailed(Step[RenderJob]):
    def execute(self, context: Context, input: RenderJob) -> StepDecision:
        ORDER_STATUS.set(context, "failed")
        return force_fail(f"photo {input.photo.photo_id} could not be rendered")


@dataclass(frozen=True)
class PackJob:
    order_number: str
    round: JoinRound


# dex:group group-id:pack group-label:"Pack"
# dex:explanation text:"When every photo is rendered, write the packing summary and finish."
class PackOrderStep(Step[PackJob]):
    def __init__(self, rendered: Join[RenderResult]) -> None:
        self.rendered = rendered

    def wait_for(self, context: Context, input: PackJob) -> Wait:
        return Wait.until(self.rendered.for_all_branches(input.round))

    def execute(self, context: Context, input: PackJob) -> StepDecision:
        results = sorted(self.rendered.branch_results(context, input.round),
                         key=lambda r: r.index)
        summary = PackingSummary(input.order_number, len(results), results)
        PACKING_SUMMARY.set(context, summary)
        ORDER_STATUS.set(context, "ready")
        return graceful_complete(summary)


def _job(order_number: str, index: int, photo: Photo) -> Callable[[JoinRound], StepMovement]:
    return lambda rnd: StepMovement.of(RenderPhoto, RenderJob(order_number, index, photo, rnd))


# dex:group group-id:setup group-label:"Setup"
# dex:explanation text:"Start one render Step per photo, all at once, and the Step that packs."
class StartRendering(Step[OrderInput]):
    def __init__(self, rendered: Join[RenderResult]) -> None:
        self.rendered = rendered

    def execute(self, context: Context, input: OrderInput) -> StepDecision:
        ORDER_STATUS.set(context, "rendering")
        return go_to_many(*self.rendered.fork(
            context,
            [_job(input.order_number, i, p) for i, p in enumerate(input.photos)],
            lambda rnd: StepMovement.of(PackOrderStep, PackJob(input.order_number, rnd)),
        ))


class PrintOrderFlow(Flow[OrderInput]):
    rendered = Join("photo-rendered", RenderResult)

    def __init__(self) -> None:
        self.start = StartRendering(self.rendered)
        self.render = RenderPhoto(self.rendered)
        self.failed = RenderFailed()
        self.pack = PackOrderStep(self.rendered)

    def get_steps(self) -> StepList[OrderInput]:
        return StepList.start_step(self.start).other_steps(self.render, self.failed, self.pack)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(ORDER_STATUS, PACKING_SUMMARY, self.rendered)
