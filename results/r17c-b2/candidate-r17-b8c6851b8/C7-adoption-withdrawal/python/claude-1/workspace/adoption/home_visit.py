"""HomeVisitFlow: one home visit, identified by its visit number (the Flow ID).

Applications and partner shelters both start it through `start_home_visit`.
"""
import os
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    AsyncClient, AsyncContext, Attribute, Context, Flow, FlowAlreadyStartedError, FlowTimeoutPolicy,
    IdReusePolicy, PersistenceSchema, Step, StepDecision, StepList, StartFlowOptions,
    Timer, Wait, force_complete, go_to,
)

from . import visit_service

VISIT_TIMEOUT = timedelta(days=21)
POLL_SECONDS = int(os.environ.get("ADOPTION_POLL_SECONDS", "30"))


@dataclass(frozen=True)
class VisitRequest:
    visit_number: str
    application_number: str = ""
    applicant: str = ""
    animal: str = ""


@dataclass(frozen=True)
class PollInput:
    request: VisitRequest
    wait: bool = True


VISIT_REQUEST = Attribute("visit-request", VisitRequest)
VISIT_STATUS = Attribute("visit-status", str)  # last status seen at the visit service
VISIT_RESULT = Attribute("visit-result", str)  # pass | fail | cancelled | timed_out


class BookVisit(Step[VisitRequest]):
    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: VisitRequest
    ) -> StepDecision:
        # Same reference on every retry of this run; a new run is a new booking.
        reference = f"{context.flow_id}:{context.run_id}"
        status = await visit_service.book_visit(
            reference, input.visit_number, input.application_number, input.applicant, input.animal
        )
        VISIT_STATUS.set(context, status)
        return go_to(AwaitVisit, PollInput(input, wait=True))


class AwaitVisit(Step[PollInput]):
    def wait_for(self, context: Context, input: PollInput) -> Wait:
        if not input.wait:
            return Wait.skip_immediately()
        return Wait.until(Timer.by_duration(timedelta(seconds=POLL_SECONDS)))

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: PollInput
    ) -> StepDecision:
        status = await visit_service.visit_status(input.request.visit_number)
        VISIT_STATUS.set(context, status)
        if status in ("pass", "fail", "cancelled"):
            VISIT_RESULT.set(context, status)
            return force_complete(status)
        return go_to(AwaitVisit, PollInput(input.request, wait=True))


class HomeVisitFlow(Flow[VisitRequest]):
    def __init__(self) -> None:
        self.book = BookVisit()
        self.await_visit = AwaitVisit()

    def get_steps(self) -> StepList[VisitRequest]:
        return StepList.start_step(self.book).other_steps(self.await_visit)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(VISIT_REQUEST, VISIT_STATUS, VISIT_RESULT)

    async def handle_timeout(self, context: AsyncContext) -> StepDecision:  # type: ignore[override]
        # 21 days passed and nobody stopped the visit: no visitor must come any more.
        request = VISIT_REQUEST.get(context)
        number = request.visit_number if request else context.flow_id
        await visit_service.cancel_visit(number)
        VISIT_RESULT.set(context, "timed_out")
        return force_complete("timed_out")


async def start_home_visit(client: AsyncClient, flow: HomeVisitFlow, request: VisitRequest,
                           request_id: str) -> str:
    """Start the visit job for request.visit_number; returns its run ID.

    Every starter sets the 21 day limit. Raises FlowAlreadyStartedError when another
    logical start already owns this visit number.
    """
    options = (
        StartFlowOptions(
            timeout=VISIT_TIMEOUT,
            timeout_policy=FlowTimeoutPolicy.HANDLER,
            id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING,
            request_id=request_id,
            ignore_already_started=True,
        )
        .with_attribute(VISIT_REQUEST, request)
    )
    return await client.start_flow(flow, request.visit_number, request, options)


__all__ = ["HomeVisitFlow", "VisitRequest", "start_home_visit", "VISIT_RESULT", "VISIT_STATUS",
           "VISIT_REQUEST", "FlowAlreadyStartedError"]
