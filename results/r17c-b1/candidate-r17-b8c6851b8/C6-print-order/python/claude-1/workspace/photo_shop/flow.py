"""Print order Flow: render every photo in parallel, then produce the packing summary."""
import os
from dataclasses import dataclass, field
from datetime import timedelta

import httpx
from dex import (
    Attribute, Context, Flow, Join, JoinRound, PersistenceSchema, RetryPolicy,
    Step, StepDecision, StepList, StepMovement, StepOptions, Wait, go_to_many,
    graceful_complete, rpc, RPCResult,
)

STATUS_RENDERING = "rendering"
STATUS_READY = "ready"


@dataclass
class Photo:
    photo_id: str
    print_size: str
    paper_type: str


@dataclass
class OrderRequest:
    order_number: str
    photos: list[Photo] = field(default_factory=list)


@dataclass
class PhotoResult:
    photo_id: str
    rendered_file: str


@dataclass
class PackingSummary:
    order_number: str
    photo_count: int
    results: list[PhotoResult] = field(default_factory=list)


@dataclass
class RenderInput:
    order_number: str
    photo: Photo
    join_round: JoinRound


@dataclass
class PackInput:
    order_number: str
    join_round: JoinRound


ORDER_STATUS = Attribute("order-status", str)
PACKING_SUMMARY = Attribute("packing-summary", PackingSummary)
RENDER_RESULTS = Join("render-results", PhotoResult)

RENDER_CALL_TIMEOUT = timedelta(minutes=5)


class StartRendering(Step[OrderRequest]):
    """Fan out: one independent Step (own retries) per photo."""

    def execute(self, context: Context, input: OrderRequest) -> StepDecision:
        ORDER_STATUS.set(context, STATUS_RENDERING)

        def branch(photo: Photo):
            return lambda join_round: StepMovement.of(
                RenderPhoto, RenderInput(input.order_number, photo, join_round)
            )

        movements = RENDER_RESULTS.fork(
            context,
            [branch(p) for p in input.photos],
            lambda join_round: StepMovement.of(
                PackOrder, PackInput(input.order_number, join_round)
            ),
        )
        return go_to_many(*movements)


class RenderPhoto(Step[RenderInput]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=RENDER_CALL_TIMEOUT + timedelta(seconds=30),
            heartbeat_timeout=RENDER_CALL_TIMEOUT + timedelta(minutes=1),
            # keep trying a failing render for up to an hour
            execute_retry=RetryPolicy(
                initial_interval=timedelta(seconds=5),
                maximum_interval=timedelta(minutes=2),
                total_duration=timedelta(hours=1),
            ),
        )

    def execute(self, context: Context, input: RenderInput) -> StepDecision:
        base = os.environ["DEX_TEST_SERVICES_URL"]
        resp = httpx.post(
            f"{base}/render/photos",
            json={
                "order_number": input.order_number,
                "photo_id": input.photo.photo_id,
                "print_size": input.photo.print_size,
                "paper_type": input.photo.paper_type,
            },
            timeout=RENDER_CALL_TIMEOUT.total_seconds(),
        )
        resp.raise_for_status()  # 503 etc. -> attempt fails -> this Step alone retries
        body = resp.json()
        result = PhotoResult(body["photo_id"], body["rendered_file"])
        return RENDER_RESULTS.end_branch(context, input.join_round, result)


class PackOrder(Step[PackInput]):
    def wait_for(self, context: Context, input: PackInput) -> Wait:
        return Wait.until(RENDER_RESULTS.for_all_branches(input.join_round))

    def execute(self, context: Context, input: PackInput) -> StepDecision:
        results = list(RENDER_RESULTS.branch_results(context, input.join_round))
        summary = PackingSummary(input.order_number, len(results), results)
        PACKING_SUMMARY.set(context, summary)
        ORDER_STATUS.set(context, STATUS_READY)
        return graceful_complete(summary)


class PrintOrderFlow(Flow[OrderRequest]):
    def __init__(self) -> None:
        self.start_rendering = StartRendering()
        self.render_photo = RenderPhoto()
        self.pack_order = PackOrder()

    def get_steps(self) -> StepList[OrderRequest]:
        return StepList.start_step(self.start_rendering).other_steps(
            self.render_photo, self.pack_order
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(ORDER_STATUS, PACKING_SUMMARY, RENDER_RESULTS)
