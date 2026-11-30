"""HomeVisitFlow: one tracked home-visit job. Flow ID == visit number.

Started by adoption applications and directly by partner shelters. Looked up, retried and
stopped by visit number: stop it with the `cancel_visit` RPC (not a raw StopFlow), which cancels
the booking at the visit service so that no visitor is sent.
"""
import math
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    Attribute, Context, Flow, FlowTimeoutPolicy, IdReusePolicy, PersistenceSchema, RPCResult, Step,
    StepDecision, StepList, StepMovement, StartFlowOptions, Timer, Wait, force_complete, go_to,
    graceful_complete, rpc,
)

from . import visit_service

VISIT_TIMEOUT = timedelta(days=21)
POLL_FIRST_SECONDS = 1
POLL_MAX_SECONDS = 300

VISIT_NUMBER = Attribute("visit-number", str)
APPLICATION_NUMBER = Attribute("application-number", str)  # business identity of the requester
VISIT_STATUS = Attribute("visit-status", str)  # booking|scheduled|cancelling|pass|fail|cancelled|timed_out
VISIT_RESULT = Attribute("visit-result", str)  # final: pass|fail|cancelled|timed_out


@dataclass(frozen=True)
class HomeVisitRequest:
    visit_number: str
    application_number: str = ""
    applicant: str = ""
    animal: str = ""


@dataclass(frozen=True)
class PollState:
    visit_number: str
    polls: int = 0


@dataclass(frozen=True)
class CancelRequest:
    visit_number: str


# dex:group group-id:visit group-label:"Visit"
# dex:explanation text:"Book the home visit at the visit service, once per run."
class BookVisit(Step[HomeVisitRequest]):
    def execute(self, context: Context, input: HomeVisitRequest) -> StepDecision:
        # Reference is stable across retries of this run and new for a later run of the same visit number.
        status = visit_service.book_visit(
            f"{input.visit_number}/{context.run_id}",
            input.visit_number, input.application_number, input.applicant, input.animal,
        )
        VISIT_STATUS.set(context, status)
        return go_to(PollVisit, PollState(input.visit_number))


# dex:group group-id:visit group-label:"Visit"
# dex:explanation text:"Wait, then ask the visit service whether the visit is done; repeat with growing delay."
class PollVisit(Step[PollState]):
    def wait_for(self, context: Context, input: PollState) -> Wait:
        seconds = min(math.ceil(POLL_FIRST_SECONDS * 1.5 ** input.polls), POLL_MAX_SECONDS)
        return Wait.until(Timer.by_duration(timedelta(seconds=seconds)))

    def execute(self, context: Context, input: PollState) -> StepDecision:
        status = visit_service.visit_status(input.visit_number)
        if status == "scheduled":
            return go_to(PollVisit, PollState(input.visit_number, min(input.polls + 1, 40)))
        VISIT_STATUS.set(context, status)
        VISIT_RESULT.set(context, status)
        return graceful_complete(status)


# dex:group group-id:stop group-label:"Stop"
# dex:explanation text:"Cancel the booking so that no visitor is sent, then close the job."
class CancelVisit(Step[CancelRequest]):
    def execute(self, context: Context, input: CancelRequest) -> StepDecision:
        status = visit_service.cancel_visit(input.visit_number)
        # A visit that was already done keeps pass/fail.
        VISIT_STATUS.set(context, status)
        VISIT_RESULT.set(context, status)
        return force_complete(status)


class HomeVisitFlow(Flow[HomeVisitRequest]):
    def __init__(self) -> None:
        self.book_visit = BookVisit()
        self.poll_visit = PollVisit()
        self.cancel_step = CancelVisit()

    def get_steps(self) -> StepList[HomeVisitRequest]:
        return StepList.start_step(self.book_visit).other_steps(self.poll_visit, self.cancel_step)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(VISIT_NUMBER, APPLICATION_NUMBER, VISIT_STATUS, VISIT_RESULT)

    @rpc(timeout=timedelta(seconds=10))
    def cancel_visit(self, context: Context) -> RPCResult[str]:
        """Stop the visit: cancels the booking at the visit service and closes the job."""
        VISIT_STATUS.set(context, "cancelling")
        return RPCResult(
            "cancelling",
            next_steps=(StepMovement.of(self.cancel_step, CancelRequest(VISIT_NUMBER.get(context))),),
        ).with_canceling_steps(BookVisit, PollVisit)

    def handle_timeout(self, context: Context) -> StepDecision:
        """21 days without a result: cancel the booking and end on our own."""
        visit_number = VISIT_NUMBER.get(context)
        status = visit_service.cancel_visit(visit_number)
        result = status if status in ("pass", "fail") else "timed_out"
        VISIT_STATUS.set(context, result)
        VISIT_RESULT.set(context, result)
        return force_complete(result)


def home_visit_start_options(request: HomeVisitRequest, request_id: str | None) -> StartFlowOptions:
    options = StartFlowOptions(
        timeout=VISIT_TIMEOUT,
        timeout_policy=FlowTimeoutPolicy.HANDLER,
        # A finished or cancelled visit can be booked again as a new run.
        id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING,
        request_id=request_id,
        ignore_already_started=request_id is not None,
    )
    return (
        options.with_attribute(VISIT_NUMBER, request.visit_number)
        .with_attribute(APPLICATION_NUMBER, request.application_number)
        .with_attribute(VISIT_STATUS, "booking")
    )
