from dataclasses import dataclass, field
from datetime import timedelta
from typing import Callable

from dex import (
    Attribute, Channel, Context, Flow, PersistenceSchema, RetryPolicy, Step,
    StepDecision, StepList, StepMovement, StepOptions, Wait, dead_end,
    force_fail, go_to_many, graceful_complete,
)

from .render_service import PhotoSpec, render_photo

MAX_PHOTOS = 200
RENDERING, READY, FAILED = "rendering", "ready", "failed"
RENDERED, RENDER_FAILED = "RENDERED", "FAILED"


@dataclass(frozen=True)
class PrintOrder:
    order_id: str
    photos: list[PhotoSpec] = field(default_factory=list)


@dataclass(frozen=True)
class RenderJob:
    position: int  # line number in the order; keys the result even if a photo ID repeats
    photo: PhotoSpec


@dataclass(frozen=True)
class PhotoRenderResult:
    position: int
    photo_id: str
    status: str
    output_ref: str = ""


@dataclass(frozen=True)
class PackingSummary:
    order_id: str
    photo_count: int
    results: list[PhotoRenderResult] = field(default_factory=list)


@dataclass(frozen=True)
class AwaitInput:
    order_id: str
    photo_count: int


ORDER_STATUS = Attribute("order-status", str)
PACKING_SUMMARY = Attribute("packing-summary", PackingSummary)
# One message per photo; the only way a render result reaches the join.
RENDER_RESULTS = Channel("render-results", PhotoRenderResult)


class PublishRenderFailure(Step[RenderJob]):
    """Route taken once a photo's retries are exhausted: record its result once."""

    def execute(self, context: Context, input: RenderJob) -> StepDecision:
        RENDER_RESULTS.publish(
            context, PhotoRenderResult(input.position, input.photo.photo_id, RENDER_FAILED)
        )
        return dead_end()


class RenderPhoto(Step[RenderJob]):
    """Renders exactly one photo. Retries re-run only this Step execution."""

    def __init__(self, render: Callable[[PhotoSpec], str] = render_photo) -> None:
        self._render = render

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=15),
            execute_retry=RetryPolicy(
                initial_interval=timedelta(seconds=10),
                backoff_coefficient=2.0,
                maximum_interval=timedelta(minutes=5),
                total_duration=timedelta(hours=1),
            ),
        ).on_execute_failure_proceed_to(PublishRenderFailure)

    def execute(self, context: Context, input: RenderJob) -> StepDecision:
        output_ref = self._render(input.photo)
        # Publishing commits together with this Step's completion: one result per photo.
        RENDER_RESULTS.publish(
            context, PhotoRenderResult(input.position, input.photo.photo_id, RENDERED, output_ref)
        )
        return dead_end()


class AssemblePackingSummary(Step[AwaitInput]):
    """Join: waits until every photo has published its result."""

    def wait_for(self, context: Context, input: AwaitInput) -> Wait:
        return Wait.until(RENDER_RESULTS.for_n(input.photo_count))

    def execute(self, context: Context, input: AwaitInput) -> StepDecision:
        results = sorted(RENDER_RESULTS.results(context), key=lambda r: r.position)
        summary = PackingSummary(input.order_id, len(results), results)
        PACKING_SUMMARY.set(context, summary)
        if any(r.status != RENDERED for r in results):
            ORDER_STATUS.set(context, FAILED)
            return force_fail("one or more photos could not be rendered")
        ORDER_STATUS.set(context, READY)
        return graceful_complete(summary)


class StartOrder(Step[PrintOrder]):
    def __init__(self, render_photo_step: RenderPhoto, assemble: AssemblePackingSummary) -> None:
        self._render_photo = render_photo_step
        self._assemble = assemble

    def execute(self, context: Context, input: PrintOrder) -> StepDecision:
        if not 1 <= len(input.photos) <= MAX_PHOTOS:
            ORDER_STATUS.set(context, FAILED)
            return force_fail(f"an order needs 1..{MAX_PHOTOS} photos, got {len(input.photos)}")
        ORDER_STATUS.set(context, RENDERING)
        renders = [
            StepMovement.of(self._render_photo, RenderJob(i, p)) for i, p in enumerate(input.photos)
        ]
        join = StepMovement.of(self._assemble, AwaitInput(input.order_id, len(input.photos)))
        return go_to_many(*renders, join)  # all photos render at once


class PrintOrderFlow(Flow[PrintOrder]):
    def __init__(self, render: Callable[[PhotoSpec], str] = render_photo) -> None:
        self.render_photo = RenderPhoto(render)
        self.publish_render_failure = PublishRenderFailure()
        self.assemble = AssemblePackingSummary()
        self.start_order = StartOrder(self.render_photo, self.assemble)

    def get_steps(self) -> StepList[PrintOrder]:
        return StepList.start_step(self.start_order).other_steps(
            self.render_photo, self.publish_render_failure, self.assemble
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(ORDER_STATUS, PACKING_SUMMARY, RENDER_RESULTS)
