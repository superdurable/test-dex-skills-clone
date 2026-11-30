"""AdoptionApplicationFlow: one adoption application. Flow ID == application number.

home visit (own top-level job, HomeVisitFlow) -> counselor decision; withdrawal wins until decided.
The STATUS attribute lock arbitrates the withdraw / decide RPCs and the Step that applies a visit result.
"""
import math
from dataclasses import dataclass
from datetime import timedelta
from typing import Any

from dex import (
    Attribute, Context, Flow, FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError,
    FlowNotFoundError, FlowStatus, PersistenceSchema, RPCResult, Step, StepDecision, StepList,
    StepMovement, StartFlowOptions, StepOptions, Timer, Wait, dead_end, force_fail, go_to, graceful_complete, rpc,
)

from . import visit_service
from .home_visit_flow import (
    APPLICATION_NUMBER as VISIT_APPLICATION_NUMBER, VISIT_RESULT as CHILD_VISIT_RESULT,
    HomeVisitFlow, HomeVisitRequest, home_visit_start_options,
)

POLL_FIRST_SECONDS = 1
POLL_MAX_SECONDS = 300

VISIT_PENDING = "visit_pending"
AWAITING_DECISION = "awaiting_decision"
APPROVED = "approved"
DECLINED = "declined"
WITHDRAWN = "withdrawn"
DECIDED = (APPROVED, DECLINED, WITHDRAWN)

APPLICATION_NUMBER = Attribute("application-number", str)
APPLICANT = Attribute("applicant", str)
ANIMAL = Attribute("animal", str)
STATUS = Attribute("status", str)
VISIT_NUMBER = Attribute("visit-number", str)
VISIT_RUN_ID = Attribute("visit-run-id", str)
VISIT_RESULT = Attribute("visit-result", str)  # pass|fail|cancelled|timed_out|error:<status>
STOPPED_VISIT_NUMBER = Attribute("stopped-visit-number", str)
DECISION_REASON = Attribute("decision-reason", str)


@dataclass(frozen=True)
class ApplicationRequest:
    application_number: str
    applicant: str
    animal: str


@dataclass(frozen=True)
class PollState:
    visit_number: str
    polls: int = 0


@dataclass(frozen=True)
class VisitOutcome:
    result: str


@dataclass(frozen=True)
class StopRequest:
    visit_number: str
    stop_visit: bool


@dataclass(frozen=True)
class DecisionRequest:
    approve: bool
    note: str = ""


@dataclass(frozen=True)
class ActionResult:
    applied: bool
    status: str
    stopped_visit_number: str = ""


class DexServices:
    """Late-bound Dex Client and the HomeVisitFlow instance (Registry needs the Flows first)."""

    def __init__(self) -> None:
        self.client: Any = None
        self.visit_flow: HomeVisitFlow | None = None


def visit_number_for(application_number: str) -> str:
    return f"HV-{application_number}"


# dex:group group-id:visit group-label:"Home visit"
# dex:explanation text:"Start the home-visit job for this application (idempotent), or claim the one already started for it."
class StartVisit(Step[ApplicationRequest]):
    def __init__(self, services: DexServices) -> None:
        self.services = services

    def execute(self, context: Context, input: ApplicationRequest) -> StepDecision:
        visit_number = visit_number_for(input.application_number)
        request = HomeVisitRequest(visit_number, input.application_number, input.applicant, input.animal)
        client, visit_flow = self.services.client, self.services.visit_flow
        try:
            run_id = client.start_flow(
                visit_flow, visit_number, request,
                home_visit_start_options(request, f"{context.flow_id}:home-visit"),
            )
        except FlowAlreadyStartedError:
            # Someone else (e.g. a partner shelter) started this visit number: claim it only if it is ours.
            values = client.get_attributes(visit_number, VISIT_APPLICATION_NUMBER)
            if values.get(VISIT_APPLICATION_NUMBER) != input.application_number:
                VISIT_RESULT.set(context, "error:visit-number-conflict")
                return force_fail(f"visit number {visit_number} belongs to another application")
            run_id = client.describe_flow(visit_number).run_id
        VISIT_RUN_ID.set(context, run_id)
        return go_to(PollVisit, PollState(visit_number))


# dex:group group-id:visit group-label:"Home visit"
# dex:explanation text:"Wait, then read the visit job's run status and result; repeat with growing delay until it ends."
class PollVisit(Step[PollState]):
    def __init__(self, services: DexServices) -> None:
        self.services = services

    def wait_for(self, context: Context, input: PollState) -> Wait:
        seconds = min(math.ceil(POLL_FIRST_SECONDS * 1.5 ** input.polls), POLL_MAX_SECONDS)
        return Wait.until(Timer.by_duration(timedelta(seconds=seconds)))

    def execute(self, context: Context, input: PollState) -> StepDecision:
        client = self.services.client
        again = go_to(PollVisit, PollState(input.visit_number, min(input.polls + 1, 40)))
        try:
            info = client.describe_flow(input.visit_number)
        except FlowNotFoundError:
            return again
        if info.status is FlowStatus.RUNNING:
            return again
        result = ""
        if info.status is FlowStatus.COMPLETED:
            result = client.get_attributes(input.visit_number, CHILD_VISIT_RESULT).get(CHILD_VISIT_RESULT) or ""
        return go_to(ApplyVisitResult, VisitOutcome(result or f"error:{info.status.value}"))


# dex:group group-id:visit group-label:"Home visit"
# dex:explanation text:"Apply the visit result unless the applicant already withdrew: pass waits for the counselor, anything else declines."
class ApplyVisitResult(Step[VisitOutcome]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATUS.lock(),))

    def execute(self, context: Context, input: VisitOutcome) -> StepDecision:
        if STATUS.get(context) != VISIT_PENDING:
            return dead_end()  # withdrawal won
        VISIT_RESULT.set(context, input.result)
        if input.result == "pass":
            STATUS.set(context, AWAITING_DECISION)
            return dead_end()  # the counselor's decide_application RPC continues the application
        STATUS.set(context, DECLINED)
        DECISION_REASON.set(
            context, "home visit failed" if input.result == "fail" else f"home visit did not pass ({input.result})"
        )
        return graceful_complete(DECLINED)


# dex:group group-id:withdraw group-label:"Withdrawal"
# dex:explanation text:"Stop the home visit so no visitor is sent (visit job RPC, then the visit service directly), then close."
class StopVisit(Step[StopRequest]):
    def __init__(self, services: DexServices) -> None:
        self.services = services

    def execute(self, context: Context, input: StopRequest) -> StepDecision:
        if input.stop_visit:
            client, visit_flow = self.services.client, self.services.visit_flow
            try:
                client.invoke_rpc(visit_flow.cancel_visit, input.visit_number)
            except (FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowClosingError):
                pass  # not started yet or already ended
            # Also cancel at the service itself: covers a visit job whose booking has not arrived yet
            # (the service cancels it on arrival); a visit that is already done is unchanged.
            visit_service.cancel_visit(input.visit_number)
        return graceful_complete(WITHDRAWN)


# dex:group group-id:decision group-label:"Decision"
# dex:explanation text:"Close the application after the counselor's decision."
class CloseApplication(Step[str]):
    def execute(self, context: Context, input: str) -> StepDecision:
        return graceful_complete(input)


class AdoptionApplicationFlow(Flow[ApplicationRequest]):
    def __init__(self, services: DexServices) -> None:
        self.start_visit = StartVisit(services)
        self.poll_visit = PollVisit(services)
        self.apply_visit_result = ApplyVisitResult()
        self.stop_visit = StopVisit(services)
        self.close_application = CloseApplication()

    def get_steps(self) -> StepList[ApplicationRequest]:
        return StepList.start_step(self.start_visit).other_steps(
            self.poll_visit, self.apply_visit_result, self.stop_visit, self.close_application
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            APPLICATION_NUMBER, APPLICANT, ANIMAL, STATUS, VISIT_NUMBER, VISIT_RUN_ID, VISIT_RESULT,
            STOPPED_VISIT_NUMBER, DECISION_REASON,
        )

    @rpc(timeout=timedelta(seconds=10), lock_attributes=(STATUS.lock(),))
    def decide_application(self, context: Context, decision: DecisionRequest) -> RPCResult[ActionResult]:
        """Counselor approves or declines; only after a passed visit and before a withdrawal."""
        status = STATUS.get(context)
        if status != AWAITING_DECISION:
            return RPCResult(ActionResult(False, status, STOPPED_VISIT_NUMBER.get(context) or ""))
        final = APPROVED if decision.approve else DECLINED
        STATUS.set(context, final)
        if decision.note:
            DECISION_REASON.set(context, decision.note)
        return RPCResult(
            ActionResult(True, final), next_steps=(StepMovement.of(self.close_application, final),)
        )

    @rpc(timeout=timedelta(seconds=10), lock_attributes=(STATUS.lock(),))
    def withdraw_application(self, context: Context) -> RPCResult[ActionResult]:
        """Applicant withdraws; wins over any visit result or decision not yet applied."""
        status = STATUS.get(context)
        stopped = STOPPED_VISIT_NUMBER.get(context) or ""
        if status in DECIDED:
            return RPCResult(ActionResult(False, status, stopped))
        visit_number = VISIT_NUMBER.get(context)
        visit_going = status == VISIT_PENDING
        STATUS.set(context, WITHDRAWN)
        if visit_going:
            STOPPED_VISIT_NUMBER.set(context, visit_number)
            stopped = visit_number
        return RPCResult(
            ActionResult(True, WITHDRAWN, stopped),
            next_steps=(StepMovement.of(self.stop_visit, StopRequest(visit_number, visit_going)),),
        ).with_canceling_steps(StartVisit, PollVisit, ApplyVisitResult)


def application_start_options(request: ApplicationRequest) -> StartFlowOptions:
    return (
        StartFlowOptions(request_id=f"application-{request.application_number}", ignore_already_started=True)
        .with_attribute(APPLICATION_NUMBER, request.application_number)
        .with_attribute(APPLICANT, request.applicant)
        .with_attribute(ANIMAL, request.animal)
        .with_attribute(STATUS, VISIT_PENDING)
        .with_attribute(VISIT_NUMBER, visit_number_for(request.application_number))
    )
