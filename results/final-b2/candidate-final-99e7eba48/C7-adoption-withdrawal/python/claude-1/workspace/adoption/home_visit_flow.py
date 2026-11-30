"""The home-visit job: tracked, looked up and stopped by its own visit number."""
import asyncio
from dataclasses import dataclass
from datetime import timedelta
from typing import Protocol

from dex import (
    AsyncContext, Attribute, Context, Flow, PersistenceSchema, RetryPolicy, Step,
    StepDecision, StepList, StepMovement, StepOptions, Timer, Wait, dead_end,
    go_to, go_to_many, graceful_complete,
)

from adoption.models import (
    VERDICT_FAILED, VERDICT_PASSED, VISIT_IN_PROGRESS, VisitReport,
)
from adoption.services import VisitService

@dataclass(frozen=True)
class VisitRequest:
    """Start input of a home visit. Partner shelters leave application_number empty."""

    visit_number: str
    applicant: str
    animal: str
    application_number: str = ""



# A visit that nobody stops ends on its own after this long (business rule).
VISIT_DEADLINE = timedelta(days=21)
POLL_INTERVAL = timedelta(seconds=30)
SERVICE_CALL_TIMEOUT = timedelta(seconds=10)

DEADLINE_TIMER_ID = "visit-deadline"
VISIT_STATE = Attribute("visit-state", str)  # in_progress, passed or failed
VISIT_DETAIL = Attribute("visit-detail", str)
VISIT_APPLICANT = Attribute("visit-applicant", str)
VISIT_ANIMAL = Attribute("visit-animal", str)


class VisitReporter(Protocol):
    """Tells the owning application that the visit ended (injected)."""

    async def report_visit(self, report: VisitReport) -> None: ...


# dex:group group-id:visit group-label:"Home visit"
# dex:explanation text:"Record the visit as in progress and start the visit work and its 21-day deadline side by side."
class OpenHomeVisit(Step[VisitRequest]):
    def execute(self, context: Context, input: VisitRequest) -> StepDecision:
        VISIT_STATE.set(context, VISIT_IN_PROGRESS)
        VISIT_APPLICANT.set(context, input.applicant)
        VISIT_ANIMAL.set(context, input.animal)
        return go_to_many(
            StepMovement.of(AwaitVisitResult, input),
            StepMovement.of(VisitDeadline, input),
        )


# dex:group group-id:visit group-label:"Home visit"
# dex:explanation text:"Ask the visit service until the visit has a pass or fail result."
class AwaitVisitResult(Step[VisitRequest]):
    def __init__(self, visits: VisitService) -> None:
        self.visits = visits

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=VISIT_DEADLINE + timedelta(days=1),
            heartbeat_timeout=timedelta(minutes=2),
            execute_retry=RetryPolicy(
                maximum_attempts=3, total_duration=VISIT_DEADLINE + timedelta(days=2)
            ),
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: VisitRequest
    ) -> StepDecision:
        polls = context.get_last_heartbeat_value(int) or 0
        while True:
            if context.is_cancellation_requested():
                return dead_end()
            result = await asyncio.wait_for(
                self.visits.get_visit_result(input.visit_number),
                SERVICE_CALL_TIMEOUT.total_seconds(),
            )
            if result.state in (VERDICT_PASSED, VERDICT_FAILED):
                report = VisitReport(
                    input.visit_number, input.application_number, result.state, result.detail
                )
                return go_to(RecordVisitOutcome, report).with_canceling_steps(VisitDeadline)
            polls += 1
            await context.heartbeat(polls)
            await asyncio.sleep(POLL_INTERVAL.total_seconds())


# dex:group group-id:visit group-label:"Home visit"
# dex:explanation text:"After 21 days without a result, fail the visit."
class VisitDeadline(Step[VisitRequest]):
    def wait_for(self, context: Context, input: VisitRequest) -> Wait:
        return Wait.until(Timer.by_duration(VISIT_DEADLINE, condition_id=DEADLINE_TIMER_ID))

    def execute(self, context: Context, input: VisitRequest) -> StepDecision:
        report = VisitReport(
            input.visit_number,
            input.application_number,
            VERDICT_FAILED,
            "no result within 21 days",
        )
        return go_to(RecordVisitOutcome, report).with_canceling_steps(AwaitVisitResult)


# dex:group group-id:visit group-label:"Home visit"
# dex:explanation text:"Store the first outcome of the visit and ignore any later one."
class RecordVisitOutcome(Step[VisitReport]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(VISIT_STATE.lock(),))

    def execute(self, context: Context, input: VisitReport) -> StepDecision:
        if VISIT_STATE.get(context) != VISIT_IN_PROGRESS:
            return dead_end()
        VISIT_STATE.set(context, input.verdict)
        VISIT_DETAIL.set(context, input.detail)
        return go_to(ReportVisitOutcome, input)


# dex:group group-id:visit group-label:"Home visit"
# dex:explanation text:"Tell the owning application the outcome, when a shelter application started the visit."
class ReportVisitOutcome(Step[VisitReport]):
    def __init__(self, reporter: VisitReporter) -> None:
        self.reporter = reporter

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_retry=RetryPolicy(maximum_attempts=5))

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: VisitReport
    ) -> StepDecision:
        if input.application_number:
            await self.reporter.report_visit(input)
        return graceful_complete(input.verdict)


class HomeVisitFlow(Flow[VisitRequest]):
    def __init__(self, visits: VisitService, reporter: VisitReporter) -> None:
        self.open_home_visit = OpenHomeVisit()
        self.await_visit_result = AwaitVisitResult(visits)
        self.visit_deadline = VisitDeadline()
        self.record_visit_outcome = RecordVisitOutcome()
        self.report_visit_outcome = ReportVisitOutcome(reporter)

    def get_steps(self) -> StepList[VisitRequest]:
        return StepList.start_step(self.open_home_visit).other_steps(
            self.await_visit_result,
            self.visit_deadline,
            self.record_visit_outcome,
            self.report_visit_outcome,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(VISIT_STATE, VISIT_DETAIL, VISIT_APPLICANT, VISIT_ANIMAL)
