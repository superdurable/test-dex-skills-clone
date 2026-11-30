"""Home visit job: its own top-level Flow, Flow ID == visit number."""
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    Attribute, Context, Flow, FlowTimeoutPolicy, PersistenceSchema, StartFlowOptions, Step,
    StepDecision, StepList, Timer, Wait, force_complete, go_to, graceful_complete,
    graceful_completion_requested, is_graceful_completion_condition_completed,
)
from dex import FlowAlreadyStartedError

from . import visit_service

VISIT_TIMEOUT = timedelta(days=21)
MAX_POLL_SECONDS = 600

# pass | fail | cancelled | timed_out | stopped  (absent while the visit is going)
VISIT_OUTCOME = Attribute("visit-outcome", str)
VISIT_APPLICATION = Attribute("visit-application-number", str)


@dataclass(frozen=True)
class VisitRequest:
    visit_number: str
    application_number: str = ""
    applicant: str = ""
    animal: str = ""


@dataclass(frozen=True)
class Tracking:
    poll_seconds: int = 5


# dex:group group-id:visit group-label:"Visit"
# dex:explanation text:"Book the visit at the visit service, once per run."
class BookVisit(Step[VisitRequest]):
    def execute(self, context: Context, input: VisitRequest) -> StepDecision:
        # Reference is stable over retries of this run; a later run books again.
        visit_service.book(
            f"{context.flow_id}:{context.run_id}", input.visit_number,
            input.application_number, input.applicant, input.animal,
        )
        return go_to(TrackVisit, Tracking())


# dex:group group-id:visit group-label:"Visit"
# dex:explanation text:"Poll the visit result with growing intervals until pass or fail, or stop on request."
class TrackVisit(Step[Tracking]):
    def wait_for(self, context: Context, input: Tracking) -> Wait:
        return Wait.any_of(
            Timer.by_duration(timedelta(seconds=input.poll_seconds)),
            graceful_completion_requested(),
        )

    def execute(self, context: Context, input: Tracking) -> StepDecision:
        if is_graceful_completion_condition_completed(context):
            visit_service.cancel(context.flow_id)
            VISIT_OUTCOME.set(context, "stopped")
            return graceful_complete("stopped")
        state = visit_service.status(context.flow_id)
        if state == "scheduled":
            return go_to(TrackVisit, Tracking(min(input.poll_seconds * 2, MAX_POLL_SECONDS)))
        VISIT_OUTCOME.set(context, state)
        return graceful_complete(state)


class HomeVisitFlow(Flow[VisitRequest]):
    def __init__(self) -> None:
        self.book_visit = BookVisit()
        self.track_visit = TrackVisit()

    def get_steps(self) -> StepList[VisitRequest]:
        return StepList.start_step(self.book_visit).other_steps(self.track_visit)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(VISIT_OUTCOME, VISIT_APPLICATION)

    def handle_timeout(self, context: Context) -> StepDecision:
        # 21 days without result: no visitor may be sent any more.
        visit_service.cancel(context.flow_id)
        VISIT_OUTCOME.set(context, "timed_out")
        return force_complete("timed_out")


def start_visit(client, flow: HomeVisitFlow, request: VisitRequest, request_id: str) -> str:
    """Start a visit job. Used by the application and by partner shelters alike."""
    options = StartFlowOptions(
        timeout=VISIT_TIMEOUT,
        timeout_policy=FlowTimeoutPolicy.HANDLER,
        request_id=request_id,
        ignore_already_started=True,
    ).with_attribute(VISIT_APPLICATION, request.application_number)
    return client.start_flow(flow, request.visit_number, request, options)


def is_already_started(exc: Exception) -> bool:
    return isinstance(exc, FlowAlreadyStartedError)
