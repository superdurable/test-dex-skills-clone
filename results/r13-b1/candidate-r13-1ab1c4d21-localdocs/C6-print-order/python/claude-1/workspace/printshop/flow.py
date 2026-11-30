"""Print order process: render every photo in parallel, then pack."""
import os
from dataclasses import dataclass, field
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
class PrintOrder:
    order_number: str
    photos: list[Photo] = field(default_factory=list)


@dataclass(frozen=True)
class PhotoResult:
    position: int  # index of the photo in the order (photo IDs may repeat)
    photo_id: str
    rendered: bool
    rendered_file: str = ""
    error: str = ""


@dataclass(frozen=True)
class PackingSummary:
    order_number: str
    photo_count: int
    results: list[PhotoResult] = field(default_factory=list)


@dataclass(frozen=True)
class RenderTask:
    order_number: str
    position: int
    photo: Photo
    round: JoinRound


@dataclass(frozen=True)
class PackTask:
    order_number: str
    round: JoinRound


ORDER_STATUS = Attribute("order-status", str)  # rendering | ready | failed
PACKING_SUMMARY = Attribute("packing-summary", PackingSummary)

RENDER_CALL_TIMEOUT = timedelta(minutes=5)


def _task_builder(order: PrintOrder, position: int) -> Callable[[JoinRound], StepMovement]:
    return lambda rnd: StepMovement.of(
        RenderPhoto, RenderTask(order.order_number, position, order.photos[position], rnd))


# dex:group group-id:intake group-label:"Intake"
# dex:explanation text:"Start rendering every photo of the order at the same time."
class StartRendering(Step[PrintOrder]):
    def __init__(self, rendered: Join[PhotoResult]) -> None:
        self.rendered = rendered

    def execute(self, context: Context, input: PrintOrder) -> StepDecision:
        ORDER_STATUS.set(context, "rendering")
        return go_to_many(*self.rendered.fork(
            context,
            [_task_builder(input, i) for i in range(len(input.photos))],
            lambda rnd: StepMovement.of(PackOrder, PackTask(input.order_number, rnd)),
        ))


# dex:group group-id:render group-label:"Render"
# dex:explanation text:"Render one photo; retried alone for up to an hour."
class RenderPhoto(Step[RenderTask]):
    def __init__(self, rendered: Join[PhotoResult]) -> None:
        self.rendered = rendered

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=RENDER_CALL_TIMEOUT + timedelta(seconds=30),
            heartbeat_timeout=RENDER_CALL_TIMEOUT + timedelta(minutes=1),
            execute_retry=RetryPolicy(total_duration=timedelta(hours=1)),
        ).on_execute_failure_proceed_to(RenderFailed)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: RenderTask
    ) -> StepDecision:
        url = os.environ["DEX_TEST_SERVICES_URL"].rstrip("/") + "/render/photos"
        async with httpx.AsyncClient(timeout=RENDER_CALL_TIMEOUT.total_seconds()) as http:
            resp = await http.post(url, json={
                "order_number": input.order_number,
                "photo_id": input.photo.photo_id,
                "print_size": input.photo.print_size,
                "paper_type": input.photo.paper_type,
            })
        resp.raise_for_status()  # non-2xx -> retry this photo only
        file = resp.json()["rendered_file"]
        return self.rendered.end_branch(context, input.round, PhotoResult(
            input.position, input.photo.photo_id, True, rendered_file=file))


# dex:group group-id:render group-label:"Render"
# dex:explanation text:"Report a photo whose renders kept failing for an hour."
class RenderFailed(Step[RenderTask]):
    def __init__(self, rendered: Join[PhotoResult]) -> None:
        self.rendered = rendered

    def execute(self, context: Context, input: RenderTask) -> StepDecision:
        err = context.recovery_error
        return self.rendered.end_branch(context, input.round, PhotoResult(
            input.position, input.photo.photo_id, False,
            error=(err.detail if err is not None else "render failed")))


# dex:group group-id:pack group-label:"Pack"
# dex:explanation text:"When every photo is rendered, produce the packing summary."
class PackOrder(Step[PackTask]):
    def __init__(self, rendered: Join[PhotoResult]) -> None:
        self.rendered = rendered

    def wait_for(self, context: Context, input: PackTask) -> Wait:
        return Wait.until(self.rendered.for_all_branches(input.round))

    def execute(self, context: Context, input: PackTask) -> StepDecision:
        results = sorted(self.rendered.branch_results(context, input.round),
                         key=lambda r: r.position)
        summary = PackingSummary(input.order_number, len(results), list(results))
        if not all(r.rendered for r in results):
            ORDER_STATUS.set(context, "failed")
            bad = ", ".join(r.photo_id for r in results if not r.rendered)
            return force_fail(f"photos not rendered: {bad}")
        PACKING_SUMMARY.set(context, summary)
        ORDER_STATUS.set(context, "ready")
        return graceful_complete(summary)


class PrintOrderFlow(Flow[PrintOrder]):
    rendered = Join("photo-rendered", PhotoResult)

    def __init__(self) -> None:
        self.start = StartRendering(self.rendered)
        self.render = RenderPhoto(self.rendered)
        self.failed = RenderFailed(self.rendered)
        self.pack = PackOrder(self.rendered)

    def get_steps(self) -> StepList[PrintOrder]:
        return StepList.start_step(self.start).other_steps(self.render, self.failed, self.pack)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(ORDER_STATUS, PACKING_SUMMARY, self.rendered)
