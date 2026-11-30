"""The adoption application: home visit, counselor decision, withdrawal."""
from dataclasses import dataclass
from datetime import timedelta
from typing import Protocol

from dex import (
    Action, AsyncContext, Attribute, AttributeMatch, Channel, Context, Flow,
    PersistenceSchema, RetryPolicy, RPCResult, Step, StepDecision, StepList,
    StepOptions, Timer, Wait, go_to, graceful_complete, rpc, when_attribute_matches,
)

from adoption.models import (
    STATUS_APPROVED, STATUS_AWAITING_COUNSELOR, STATUS_AWAITING_VISIT, STATUS_DECLINED,
    STATUS_WITHDRAWN, STOP_ALREADY_ENDED, STOP_NOT_NEEDED, STOP_PENDING, STOP_STOPPED,
    VERDICT_PASSED, VisitReading, VisitReport,
)
from adoption.home_visit_flow import VisitRequest

# How often the application checks the visit itself, in case no report arrived
# (visit stopped by the visit team, or a lost report).
VISIT_RECONCILE_INTERVAL = timedelta(days=1)


class VisitOperations(Protocol):
    """The application's view of the separate home-visit job (injected)."""

    async def start_visit(self, request: VisitRequest) -> None: ...

    async def stop_visit(self, visit_number: str) -> str:
        """Returns STOP_STOPPED, or STOP_ALREADY_ENDED when it was not running."""
        ...

    async def read_visit(self, visit_number: str) -> VisitReading: ...


@dataclass(frozen=True)
class ApplicationRequest:
    application_number: str
    applicant: str
    animal: str


@dataclass(frozen=True)
class ApplicationOutcome:
    status: str
    detail: str = ""


@dataclass(frozen=True)
class WithdrawalRequest:
    reason: str = ""


@dataclass(frozen=True)
class DecisionInput:
    decision: str  # "approve" or "decline"
    note: str = ""


# Status is the single fact that settles every race: it only changes under its lock.
STATUS = Attribute("status", str)
APPLICANT = Attribute("applicant", str)
ANIMAL = Attribute("animal", str)
VISIT_NUMBER = Attribute("visit-number", str)
DECISION_NOTE = Attribute("decision-note", str)
STOPPED_VISIT = Attribute("stopped-visit", str)  # set only when a withdrawal stopped a visit
VISIT_STOP_OUTCOME = Attribute("visit-stop-outcome", str)

VISIT_REPORTS = Channel("visit-reports", VisitReport)
VISIT_WITHDRAWALS = Channel("visit-withdrawals", str)
REVIEW_WITHDRAWALS = Channel("review-withdrawals", str)
COUNSELOR_DECISIONS = Channel("counselor-decisions", DecisionInput)

_STATUS_LOCK = (STATUS.lock(),)


# dex:group group-id:visit group-label:"Home visit"
# dex:explanation text:"Start the home visit for the application unless it was already withdrawn."
class StartHomeVisit(Step[ApplicationRequest]):
    def __init__(self, visits: VisitOperations) -> None:
        self.visits = visits

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_lock_attributes=_STATUS_LOCK,
            execute_retry=RetryPolicy(maximum_attempts=5),
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: ApplicationRequest
    ) -> StepDecision:
        if STATUS.get(context) == STATUS_WITHDRAWN:  # withdrawn before any visit was sent
            VISIT_STOP_OUTCOME.set(context, STOP_NOT_NEEDED)
            return graceful_complete(ApplicationOutcome(STATUS_WITHDRAWN))
        visit_number = f"visit-{input.application_number}"
        await self.visits.start_visit(
            VisitRequest(visit_number, input.applicant, input.animal, input.application_number)
        )
        APPLICANT.set(context, input.applicant)
        ANIMAL.set(context, input.animal)
        VISIT_NUMBER.set(context, visit_number)
        STATUS.set(context, STATUS_AWAITING_VISIT)
        return go_to(AwaitHomeVisit, input)


# dex:group group-id:visit group-label:"Home visit"
# dex:explanation text:"Wait for the visit result, a withdrawal, or the next check of the visit."
class AwaitHomeVisit(Step[ApplicationRequest]):
    def __init__(self, visits: VisitOperations) -> None:
        self.visits = visits

    def wait_for(self, context: Context, input: ApplicationRequest) -> Wait:
        return Wait.any_of(
            VISIT_WITHDRAWALS.for_one(),
            VISIT_REPORTS.for_one(),
            Timer.by_duration(VISIT_RECONCILE_INTERVAL),
        )

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=_STATUS_LOCK)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: ApplicationRequest
    ) -> StepDecision:
        if STATUS.get(context) == STATUS_WITHDRAWN:  # a withdrawal beats any visit result
            return go_to(StopHomeVisit, input)
        reports = VISIT_REPORTS.results(context)
        if reports:
            verdict, detail = reports[0].verdict, reports[0].detail
        else:
            reading = await self.visits.read_visit(VISIT_NUMBER.get(context))
            if not reading.ended:
                return go_to(AwaitHomeVisit, input)
            verdict, detail = reading.verdict, reading.detail
        if verdict == VERDICT_PASSED:
            STATUS.set(context, STATUS_AWAITING_COUNSELOR)
            return go_to(AwaitCounselorDecision, input)
        STATUS.set(context, STATUS_DECLINED)
        DECISION_NOTE.set(context, f"home visit failed: {detail}")
        return graceful_complete(ApplicationOutcome(STATUS_DECLINED, "home visit failed"))


# dex:group group-id:withdrawal group-label:"Withdrawal"
# dex:explanation text:"Stop the running home visit so no visitor is sent, and record its number."
class StopHomeVisit(Step[ApplicationRequest]):
    def __init__(self, visits: VisitOperations) -> None:
        self.visits = visits

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_retry=RetryPolicy(maximum_attempts=10))

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: ApplicationRequest
    ) -> StepDecision:
        visit_number = VISIT_NUMBER.get(context)
        outcome = await self.visits.stop_visit(visit_number)
        VISIT_STOP_OUTCOME.set(context, outcome)
        if outcome == STOP_STOPPED:
            STOPPED_VISIT.set(context, visit_number)
        return graceful_complete(ApplicationOutcome(STATUS_WITHDRAWN, f"visit {outcome}"))


# dex:group group-id:decision group-label:"Counselor decision"
# dex:explanation text:"Wait for the counselor's approval or decline, or for a withdrawal."
class AwaitCounselorDecision(Step[ApplicationRequest]):
    def wait_for(self, context: Context, input: ApplicationRequest) -> Wait:
        return Wait.any_of(REVIEW_WITHDRAWALS.for_one(), COUNSELOR_DECISIONS.for_one())

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=_STATUS_LOCK)

    def execute(self, context: Context, input: ApplicationRequest) -> StepDecision:
        if STATUS.get(context) == STATUS_WITHDRAWN:  # a withdrawal beats a decision
            VISIT_STOP_OUTCOME.set(context, STOP_NOT_NEEDED)
            return graceful_complete(ApplicationOutcome(STATUS_WITHDRAWN))
        decision = COUNSELOR_DECISIONS.results(context)[0]
        DECISION_NOTE.set(context, decision.note)
        if decision.decision == "approve":
            STATUS.set(context, STATUS_APPROVED)
            return graceful_complete(ApplicationOutcome(STATUS_APPROVED, decision.note))
        STATUS.set(context, STATUS_DECLINED)
        return graceful_complete(ApplicationOutcome(STATUS_DECLINED, decision.note))


class AdoptionApplicationFlow(Flow[ApplicationRequest]):
    def __init__(self, visits: VisitOperations) -> None:
        self.start_home_visit = StartHomeVisit(visits)
        self.await_home_visit = AwaitHomeVisit(visits)
        self.stop_home_visit = StopHomeVisit(visits)
        self.await_counselor_decision = AwaitCounselorDecision()

    def get_steps(self) -> StepList[ApplicationRequest]:
        return StepList.start_step(self.start_home_visit).other_steps(
            self.await_home_visit, self.stop_home_visit, self.await_counselor_decision
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            STATUS, APPLICANT, ANIMAL, VISIT_NUMBER, DECISION_NOTE, STOPPED_VISIT,
            VISIT_STOP_OUTCOME, VISIT_REPORTS, VISIT_WITHDRAWALS, REVIEW_WITHDRAWALS,
            COUNSELOR_DECISIONS,
        )

    @rpc(lock_attributes=_STATUS_LOCK)
    def withdraw_application(self, context: Context, request: WithdrawalRequest) -> RPCResult[str]:
        """The applicant withdraws. Wins over anything the Flow has not yet applied."""
        status = STATUS.get(context)
        if status in (STATUS_APPROVED, STATUS_DECLINED, STATUS_WITHDRAWN):
            return RPCResult("no_change")  # decided or already withdrawn: nothing changes
        STATUS.set(context, STATUS_WITHDRAWN)
        VISIT_STOP_OUTCOME.set(context, STOP_PENDING)
        if status == STATUS_AWAITING_COUNSELOR:
            REVIEW_WITHDRAWALS.publish(context, request.reason or "withdrawn")
        else:  # still before or during the home visit
            VISIT_WITHDRAWALS.publish(context, request.reason or "withdrawn")
        return RPCResult(STATUS_WITHDRAWN)

    @rpc(lock_attributes=_STATUS_LOCK)
    def record_visit_outcome(self, context: Context, report: VisitReport) -> RPCResult[str]:
        """Called by the home-visit job when it ends."""
        if STATUS.get(context) != STATUS_AWAITING_VISIT or report.visit_number != VISIT_NUMBER.get(
            context
        ):
            return RPCResult("ignored")
        VISIT_REPORTS.publish(context, report)
        return RPCResult("accepted")

    # dex:input field-name:decision value-type:string source:user required:true description:"approve or decline"
    # dex:input field-name:note value-type:string source:user required:false description:"Reason or comment"
    @rpc(
        lock_attributes=_STATUS_LOCK,
        action=Action(
            "Record counselor decision",
            required_permission="adoption.decide",
            condition=when_attribute_matches(
                STATUS, AttributeMatch.equal_to("awaiting_counselor")
            ),
        ),
    )
    def decide_application(self, context: Context, decision: DecisionInput) -> RPCResult[str]:
        """The adoption counselor approves or declines after a passed visit."""
        if decision.decision not in ("approve", "decline"):
            raise ValueError("decision must be 'approve' or 'decline'")
        if STATUS.get(context) != STATUS_AWAITING_COUNSELOR:
            return RPCResult("rejected: not awaiting a counselor decision")
        COUNSELOR_DECISIONS.publish(context, decision)
        return RPCResult("accepted")
