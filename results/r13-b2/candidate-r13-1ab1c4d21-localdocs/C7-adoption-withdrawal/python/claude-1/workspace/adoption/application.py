"""Adoption application Flow. Flow ID = "application-<application number>"."""
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    Attribute, Channel, Context, Flow, FlowAlreadyStartedError, FlowClosingError,
    FlowNotActiveOrNotFoundError, PersistenceSchema, RPCResult, StepDecision, StepList,
    StepOptions, StopFlowOptions, StopType, Step, Timer, Wait, go_to, graceful_complete, rpc,
)

from . import visit_service
from .config import ClientRef
from .home_visit import (
    VISIT_APPLICATION, VISIT_OUTCOME, HomeVisitFlow, VisitRequest, start_visit,
)

# Statuses
VISIT_PENDING = "visit_pending"
AWAITING_DECISION = "awaiting_decision"
APPROVED = "approved"
DECLINED = "declined"
WITHDRAWN = "withdrawn"
CLOSED = (APPROVED, DECLINED, WITHDRAWN)

POLL_MAX_SECONDS = 120


def flow_id_for(application_number: str) -> str:
    return f"application-{application_number}"


def visit_number_for(application_number: str) -> str:
    return f"visit-{application_number}"


@dataclass(frozen=True)
class ApplicationRequest:
    application_number: str
    applicant: str
    animal: str


@dataclass(frozen=True)
class Decision:
    approve: bool
    counselor: str = ""


@dataclass(frozen=True)
class VisitWatch:
    poll_seconds: int = 2
    conflict: bool = False  # the visit number belongs to another application


STATUS = Attribute("status", str)
APPLICATION_NUMBER = Attribute("application-number", str)
APPLICANT = Attribute("applicant", str)
ANIMAL = Attribute("animal", str)
VISIT_NUMBER = Attribute("visit-number", str)
VISIT_RESULT = Attribute("visit-result", str)          # pass/fail/... once known
DECLINE_REASON = Attribute("decline-reason", str)
STOP_VISIT = Attribute("visit-to-stop", str)           # set by withdrawal while the visit was going
STOPPED_VISIT = Attribute("stopped-visit-number", str)  # set once the visit has really been stopped
WAKE = Channel("wake", str)

STATUS_LOCK = STATUS.lock()


# dex:group group-id:visit group-label:"Home visit"
# dex:explanation text:"Start the home visit job under the application's visit number."
class StartVisit(Step[ApplicationRequest]):
    def __init__(self, ref: ClientRef, visit_flow: HomeVisitFlow) -> None:
        self.ref = ref
        self.visit_flow = visit_flow

    def execute(self, context: Context, input: ApplicationRequest) -> StepDecision:
        if STATUS.get(context) == WITHDRAWN:
            return go_to(AwaitVisit, VisitWatch())
        number = APPLICATION_NUMBER.get(context)
        visit_number = VISIT_NUMBER.get(context)
        request = VisitRequest(visit_number, number, APPLICANT.get(context), ANIMAL.get(context))
        client = self.ref.get()
        conflict = False
        try:
            # Same request id on every retry of this start.
            start_visit(client, self.visit_flow, request, f"visit-for:{context.flow_id}")
        except FlowAlreadyStartedError:
            # Someone else (a partner shelter) started this visit number. Claim it only for the same application.
            owner = client.get_attributes(visit_number, VISIT_APPLICATION).get(VISIT_APPLICATION, "")
            conflict = owner not in ("", number)
        return go_to(AwaitVisit, VisitWatch(conflict=conflict))


# dex:group group-id:visit group-label:"Home visit"
# dex:explanation text:"Wait for the visit result (polled) or a withdrawal; a failed visit declines the application."
class AwaitVisit(Step[VisitWatch]):
    def __init__(self, ref: ClientRef) -> None:
        self.ref = ref

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATUS_LOCK,))

    def wait_for(self, context: Context, input: VisitWatch) -> Wait:
        outcome = "conflict" if input.conflict else self._read_outcome(context)
        if outcome:
            context.set_step_execution_local("outcome", outcome)
            return Wait.skip_immediately()
        return Wait.any_of(
            WAKE.for_one(),
            Timer.by_duration(timedelta(seconds=input.poll_seconds)),
        )

    def _read_outcome(self, context: Context) -> str:
        client = self.ref.get()
        visit_number = VISIT_NUMBER.get(context)
        try:
            values = client.get_attributes(visit_number, VISIT_OUTCOME)
        except Exception:
            return ""
        outcome = values.get(VISIT_OUTCOME, "")
        if outcome:
            return outcome
        try:
            info = client.describe_flow(visit_number)
        except Exception:
            return ""
        if info.status.value != "running":
            return "stopped"  # closed without result, e.g. stopped by the visit team
        return ""

    def execute(self, context: Context, input: VisitWatch) -> StepDecision:
        status = STATUS.get(context)
        if status == VISIT_PENDING:
            outcome = context.get_step_execution_local("outcome", str)
            if not outcome:
                return go_to(AwaitVisit, VisitWatch(min(input.poll_seconds * 2, POLL_MAX_SECONDS), input.conflict))
            VISIT_RESULT.set(context, outcome)
            if outcome == "pass":
                STATUS.set(context, AWAITING_DECISION)
                return go_to(AwaitDecision, None)
            STATUS.set(context, DECLINED)
            DECLINE_REASON.set(context, f"home visit {outcome}")
            return go_to(CloseApplication, None)
        if status == AWAITING_DECISION:
            return go_to(AwaitDecision, None)
        return go_to(CloseApplication, None)  # decided/withdrawn in the meantime (withdrawal wins)


# dex:group group-id:decision group-label:"Counselor decision"
# dex:explanation text:"Wait for the counselor's decision or a withdrawal."
class AwaitDecision(Step[None]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATUS_LOCK,))

    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(WAKE.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        if STATUS.get(context) in CLOSED:
            return go_to(CloseApplication, None)
        return go_to(AwaitDecision, None)


# dex:group group-id:close group-label:"Close"
# dex:explanation text:"Stop a still-going visit after a withdrawal and finish the application."
class CloseApplication(Step[None]):
    def __init__(self, ref: ClientRef, visit_flow: HomeVisitFlow) -> None:
        self.ref = ref

    def execute(self, context: Context, input: None) -> StepDecision:
        to_stop = STOP_VISIT.get(context)
        if to_stop:
            # Stop the job first (so it books nothing new), then cancel at the service; both idempotent.
            try:
                self.ref.get().stop_flow(to_stop, StopFlowOptions(type=StopType.GRACEFUL_COMPLETE))
            except (FlowNotActiveOrNotFoundError, FlowClosingError):
                pass
            visit_service.cancel(to_stop)
            STOPPED_VISIT.set(context, to_stop)
        return graceful_complete(STATUS.get(context))


class AdoptionApplicationFlow(Flow[ApplicationRequest]):
    def __init__(self, ref: ClientRef, visit_flow: HomeVisitFlow) -> None:
        self.start_visit = StartVisit(ref, visit_flow)
        self.await_visit = AwaitVisit(ref)
        self.await_decision = AwaitDecision()
        self.close_application = CloseApplication(ref, visit_flow)

    def get_steps(self) -> StepList[ApplicationRequest]:
        return StepList.start_step(self.start_visit).other_steps(
            self.await_visit, self.await_decision, self.close_application
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            STATUS, APPLICATION_NUMBER, APPLICANT, ANIMAL, VISIT_NUMBER, VISIT_RESULT,
            DECLINE_REASON, STOP_VISIT, STOPPED_VISIT, WAKE,
        )

    @rpc(timeout=timedelta(seconds=10), lock_attributes=(STATUS_LOCK,))
    def decide(self, context: Context, decision: Decision) -> RPCResult[str]:
        """Counselor decision; only effective while awaiting it. Returns the resulting status."""
        status = STATUS.get(context)
        if status != AWAITING_DECISION:
            return RPCResult(status)
        new = APPROVED if decision.approve else DECLINED
        STATUS.set(context, new)
        if not decision.approve:
            DECLINE_REASON.set(context, "declined by counselor")
        WAKE.publish(context, "decided")
        return RPCResult(new)

    @rpc(timeout=timedelta(seconds=10), lock_attributes=(STATUS_LOCK,))
    def withdraw(self, context: Context) -> RPCResult[str]:
        """Applicant withdrawal; wins over anything not yet committed; no-op after the decision."""
        status = STATUS.get(context)
        if status not in (VISIT_PENDING, AWAITING_DECISION):
            return RPCResult(status)
        if status == VISIT_PENDING:
            STOP_VISIT.set(context, VISIT_NUMBER.get(context))
        STATUS.set(context, WITHDRAWN)
        WAKE.publish(context, "withdrawn")
        return RPCResult(WITHDRAWN)
