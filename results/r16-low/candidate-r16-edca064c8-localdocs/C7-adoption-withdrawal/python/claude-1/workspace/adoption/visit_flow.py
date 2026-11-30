"""HomeVisitFlow: one home visit, tracked by its own visit number (the Flow ID).

The visit team looks it up, retries it (starts a new run) and stops it by visit number; partner
shelters start it directly. Application flows start it as a top-level child.
"""
from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, datetime, timedelta

from dex import (
    AsyncContext, Attribute, Context, Flow, FlowTimeoutPolicy, IdReusePolicy, PersistenceSchema,
    RPCResult, StartFlowOptions, Step, StepDecision, StepList, StepMovement, Timer, Wait,
    dead_end, go_to, graceful_complete, rpc,
)

from adoption.services import Services

VISIT_DEADLINE = timedelta(days=21)
MAX_POLL_DELAY_SECONDS = 600


@dataclass(frozen=True)
class VisitRequest:
    visit_number: str
    application_number: str = ""
    applicant: str = ""
    animal: str = ""
    report_to: str = ""  # Flow ID of the application to notify; empty for partner-started visits


@dataclass(frozen=True)
class PollState:
    visit_number: str
    attempt: int = 0
    report_to: str = ""


@dataclass(frozen=True)
class CancelRequest:
    visit_number: str
    reason: str  # "stopped" | "timed_out"
    report_to: str = ""


@dataclass(frozen=True)
class VisitReport:
    visit_number: str
    run_id: str
    result: str  # pass | fail | cancelled | timed_out
    report_to: str = ""


@dataclass(frozen=True)
class VisitStopAck:
    stopping: bool  # False when the visit had already ended
    result: str


VISIT_INFO = Attribute("visit-info", VisitRequest)
VISIT_STATUS = Attribute("visit-status", str)  # scheduled | pass | fail | cancelled | timed_out
VISIT_RESULT = Attribute("visit-result", str)  # set once the visit has ended

RESULT_DONE = ("pass", "fail")


def visit_start_options(request: VisitRequest, request_id: str | None = None) -> StartFlowOptions:
    """Start options every starter uses: a 21-day limit and reuse of a visit number once closed."""
    return (
        StartFlowOptions(
            timeout=VISIT_DEADLINE,
            timeout_policy=FlowTimeoutPolicy.HANDLER,
            id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING,
            request_id=request_id,
            ignore_already_started=request_id is not None,
        ).with_attribute(VISIT_INFO, request)
    )


def _poll_delay(context: Context, attempt: int) -> timedelta:
    delay = min(2 ** attempt, MAX_POLL_DELAY_SECONDS)
    remaining = (context.flow_started_at + VISIT_DEADLINE - datetime.now(UTC)).total_seconds()
    return timedelta(seconds=max(1, min(delay, int(remaining))))


# dex:group group-id:booking group-label:"Booking"
# dex:explanation text:"Book the visit with the visit service, once per run."
class BookVisit(Step[VisitRequest]):
    def __init__(self, services: Services) -> None:
        self._services = services

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: VisitRequest
    ) -> StepDecision:
        reference = f"book:{context.flow_id}:{context.run_id}"
        status = await self._services.visits.book(
            reference, input.visit_number, input.application_number, input.applicant, input.animal)
        VISIT_INFO.set(context, input)
        VISIT_STATUS.set(context, status)
        return go_to(PollVisit, PollState(input.visit_number, 0, input.report_to))


# dex:group group-id:waiting group-label:"Waiting for the visit"
# dex:explanation text:"Check the visit's status with growing intervals until it is done or 21 days pass."
class PollVisit(Step[PollState]):
    def __init__(self, services: Services) -> None:
        self._services = services

    def wait_for(self, context: Context, input: PollState) -> Wait:
        return Wait.until(Timer.by_duration(_poll_delay(context, input.attempt)))

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: PollState
    ) -> StepDecision:
        if VISIT_RESULT.get(context):
            return dead_end()  # another path (stop or 21-day limit) already ended the visit
        status = await self._services.visits.status(input.visit_number)
        if status in RESULT_DONE or status == "cancelled":
            VISIT_STATUS.set(context, status)
            VISIT_RESULT.set(context, status)
            return go_to(ReportOutcome, VisitReport(
                input.visit_number, context.run_id, status, input.report_to))
        if datetime.now(UTC) >= context.flow_started_at + VISIT_DEADLINE:
            return go_to(CancelVisit, CancelRequest(input.visit_number, "timed_out", input.report_to))
        return go_to(PollVisit, PollState(input.visit_number, input.attempt + 1, input.report_to))


# dex:group group-id:ending group-label:"Ending the visit"
# dex:explanation text:"Cancel the visit at the service so no visitor is sent, then record how it ended."
class CancelVisit(Step[CancelRequest]):
    def __init__(self, services: Services) -> None:
        self._services = services

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: CancelRequest
    ) -> StepDecision:
        if VISIT_RESULT.get(context):  # already ended by another path: keep the first outcome
            return go_to(ReportOutcome, VisitReport(
                input.visit_number, context.run_id, VISIT_RESULT.get(context), input.report_to))
        status = await self._services.visits.cancel(input.visit_number)
        if status in RESULT_DONE:  # already done: cancelling changes nothing
            result = status
        else:
            result = "cancelled" if input.reason == "stopped" else "timed_out"
        VISIT_STATUS.set(context, result)
        VISIT_RESULT.set(context, result)
        return go_to(ReportOutcome, VisitReport(
            input.visit_number, context.run_id, result, input.report_to))


# dex:group group-id:ending group-label:"Ending the visit"
# dex:explanation text:"Tell the application that started the visit how it ended."
class ReportOutcome(Step[VisitReport]):
    def __init__(self, services: Services) -> None:
        self._services = services

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: VisitReport
    ) -> StepDecision:
        if input.report_to and self._services.report_visit is not None:
            await self._services.report_visit(input)
        return graceful_complete(input.result)


class HomeVisitFlow(Flow[VisitRequest]):
    def __init__(self, services: Services) -> None:
        self.book_visit = BookVisit(services)
        self.poll_visit = PollVisit(services)
        self.cancel_visit = CancelVisit(services)
        self.report_outcome = ReportOutcome(services)

    def get_steps(self) -> StepList[VisitRequest]:
        return StepList.start_step(self.book_visit).other_steps(
            self.poll_visit, self.cancel_visit, self.report_outcome)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(VISIT_INFO, VISIT_STATUS, VISIT_RESULT)

    @rpc(timeout=timedelta(seconds=10))
    def stop_visit(self, context: Context) -> RPCResult[VisitStopAck]:
        """Stop a visit that is still going so that no visitor is sent."""
        ended = VISIT_RESULT.get(context)
        if ended:
            return RPCResult(VisitStopAck(False, ended))
        info = VISIT_INFO.get(context)
        report_to = info.report_to if info else ""
        return RPCResult(
            VisitStopAck(True, ""),
            next_steps=(StepMovement.of(
                self.cancel_visit, CancelRequest(context.flow_id, "stopped", report_to)),),
            canceling_steps=(self.book_visit, self.poll_visit),
        )

    def handle_timeout(self, context: Context) -> StepDecision:
        """21 days passed without a stop: cancel at the service and end."""
        if VISIT_RESULT.get(context):
            return dead_end()
        info = VISIT_INFO.get(context)
        report_to = info.report_to if info else ""
        return go_to(
            self.cancel_visit, CancelRequest(context.flow_id, "timed_out", report_to)
        ).with_canceling_steps(self.book_visit, self.poll_visit)
