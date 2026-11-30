"""AdoptionApplicationFlow: one adoption application, from receipt to a final decision.

Status values: awaiting_home_visit (the initial status: every application needs a visit), awaiting_counselor, withdrawing
(a withdrawal was accepted and is being applied), approved, declined, withdrawn.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import timedelta
from typing import Protocol

from dex import (
    Action,
    AsyncContext,
    Attribute,
    AttributeMatch,
    Channel,
    Context,
    Flow,
    PersistenceSchema,
    RetryPolicy,
    RPCResult,
    Step,
    StepDecision,
    StepList,
    StepOptions,
    Wait,
    go_to,
    graceful_complete,
    rpc,
    when_attribute_matches,
)

from .home_visit_flow import HomeVisitRequest, VisitOutcome
from .services import VISIT_PASS

AWAITING_HOME_VISIT = "awaiting_home_visit"
AWAITING_COUNSELOR = "awaiting_counselor"
WITHDRAWING = "withdrawing"
APPROVED = "approved"
DECLINED = "declined"
WITHDRAWN = "withdrawn"
_FINAL = (APPROVED, DECLINED, WITHDRAWN)

STATUS = Attribute("application-status", str)
APPLICANT = Attribute("applicant", str)
ANIMAL = Attribute("animal", str)
VISIT_NUMBER = Attribute("visit-number", str)
STOPPED_VISIT_NUMBER = Attribute("stopped-visit-number", str)  # set only if a withdrawal stopped a visit
DECISION_NOTE = Attribute("decision-note", str)

VISIT_OUTCOMES = Channel("visit-outcomes", VisitOutcome)
COUNSELOR_DECISIONS = Channel("counselor-decisions", bool)  # True approves
WITHDRAWALS = Channel("withdrawals", str)  # the stated reason


@dataclass(frozen=True)
class AdoptionApplication:
    application_number: str
    applicant: str
    animal: str


@dataclass(frozen=True)
class CounselorNote:
    note: str = ""


@dataclass(frozen=True)
class WithdrawalRequest:
    reason: str = ""


@dataclass(frozen=True)
class RpcAnswer:
    accepted: bool
    status: str


@dataclass(frozen=True)
class ApplicationResult:
    application_number: str
    status: str


@dataclass(frozen=True)
class WithdrawalPlan:
    visit_number: str  # the visit that may still be running; "" when none can be


class VisitGateway(Protocol):
    async def start_visit(self, request: HomeVisitRequest) -> None: ...

    async def stop_visit(self, visit_number: str) -> bool:
        """Stop a running visit. True if this call stopped it (also on an idempotent retry)."""


def application_flow_id(application_number: str) -> str:
    return f"application-{application_number}"


def visit_number_for(application_number: str) -> str:
    return f"visit-{application_number}"


def application_number_of(flow_id: str) -> str:
    return flow_id.removeprefix("application-")


# dex:group group-id:visit group-label:"Home visit"
# dex:explanation text:"Start the home-visit job for this application."
class StartHomeVisit(Step[AdoptionApplication]):
    def __init__(self, visits: VisitGateway) -> None:
        self._visits = visits

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=1),
            execute_retry=RetryPolicy(maximum_attempts=5),
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: AdoptionApplication
    ) -> StepDecision:
        visit_number = visit_number_for(input.application_number)
        await self._visits.start_visit(
            HomeVisitRequest(visit_number, input.applicant, input.animal, input.application_number)
        )
        VISIT_NUMBER.set(context, visit_number)
        APPLICANT.set(context, input.applicant)
        ANIMAL.set(context, input.animal)
        return go_to(AwaitHomeVisit, input)


# dex:group group-id:visit group-label:"Home visit"
# dex:explanation text:"Wait for the visit result or a withdrawal; a withdrawal wins."
class AwaitHomeVisit(Step[AdoptionApplication]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATUS.lock(),))

    def wait_for(self, context: Context, input: AdoptionApplication) -> Wait:
        # Declared first, so a withdrawal wins when both are ready.
        return Wait.any_of(WITHDRAWALS.for_one(), VISIT_OUTCOMES.for_one())

    def execute(self, context: Context, input: AdoptionApplication) -> StepDecision:
        if WITHDRAWALS.results(context):
            return go_to(WithdrawApplication, WithdrawalPlan(VISIT_NUMBER.get(context) or ""))
        outcome = VISIT_OUTCOMES.results(context)[0]
        if outcome.result == VISIT_PASS:
            STATUS.set(context, AWAITING_COUNSELOR)
            return go_to(AwaitCounselorDecision, input)
        DECISION_NOTE.set(context, f"home visit {outcome.result}")
        STATUS.set(context, DECLINED)
        return graceful_complete(ApplicationResult(input.application_number, DECLINED))


# dex:group group-id:decision group-label:"Counselor decision"
# dex:explanation text:"Wait for the counselor to approve or decline, or for a withdrawal; a withdrawal wins."
class AwaitCounselorDecision(Step[AdoptionApplication]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATUS.lock(),))

    def wait_for(self, context: Context, input: AdoptionApplication) -> Wait:
        return Wait.any_of(WITHDRAWALS.for_one(), COUNSELOR_DECISIONS.for_one())

    def execute(self, context: Context, input: AdoptionApplication) -> StepDecision:
        if WITHDRAWALS.results(context):
            # The visit already ended with a pass: nothing is left to stop.
            return go_to(WithdrawApplication, WithdrawalPlan(""))
        approved = COUNSELOR_DECISIONS.results(context)[0]
        status = APPROVED if approved else DECLINED
        STATUS.set(context, status)
        return graceful_complete(ApplicationResult(input.application_number, status))


# dex:group group-id:withdrawal group-label:"Withdrawal"
# dex:explanation text:"Stop the home visit if it is still going and close the application as withdrawn."
class WithdrawApplication(Step[WithdrawalPlan]):
    def __init__(self, visits: VisitGateway) -> None:
        self._visits = visits

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=1),
            execute_retry=RetryPolicy(maximum_attempts=5),
            execute_lock_attributes=(STATUS.lock(),),
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: WithdrawalPlan
    ) -> StepDecision:
        if input.visit_number and await self._visits.stop_visit(input.visit_number):
            STOPPED_VISIT_NUMBER.set(context, input.visit_number)
        STATUS.set(context, WITHDRAWN)
        return graceful_complete(ApplicationResult(application_number_of(context.flow_id), WITHDRAWN))


class AdoptionApplicationFlow(Flow[AdoptionApplication]):
    def __init__(self, visits: VisitGateway) -> None:
        self.start_home_visit = StartHomeVisit(visits)
        self.await_home_visit = AwaitHomeVisit()
        self.await_counselor_decision = AwaitCounselorDecision()
        self.withdraw_application = WithdrawApplication(visits)

    def get_steps(self) -> StepList[AdoptionApplication]:
        return StepList.start_step(self.start_home_visit).other_steps(
            self.await_home_visit,
            self.await_counselor_decision,
            self.withdraw_application,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            STATUS,
            APPLICANT,
            ANIMAL,
            VISIT_NUMBER,
            STOPPED_VISIT_NUMBER,
            DECISION_NOTE,
            VISIT_OUTCOMES,
            COUNSELOR_DECISIONS,
            WITHDRAWALS,
        )

    # RPCs only validate against current state and publish; Steps decide.

    @rpc(lock_attributes=(STATUS.lock(),), timeout=timedelta(seconds=10))
    def record_visit_outcome(self, context: Context, outcome: VisitOutcome) -> RPCResult[RpcAnswer]:
        status = STATUS.get(context)
        # The result can arrive before StartHomeVisit commits, so match on the derived identity.
        if status != AWAITING_HOME_VISIT or outcome.application_number != application_number_of(
            context.flow_id
        ):
            return RPCResult(RpcAnswer(False, status))
        VISIT_OUTCOMES.publish(context, outcome)
        return RPCResult(RpcAnswer(True, status))

    # dex:input field-name:note value-type:string source:user required:false description:"Note for the file"
    @rpc(
        lock_attributes=(STATUS.lock(),),
        timeout=timedelta(seconds=10),
        action=Action(
            "Approve application",
            required_permission="adoption.decide",
            condition=when_attribute_matches(STATUS, AttributeMatch.equal_to(AWAITING_COUNSELOR)),
        ),
    )
    def approve_application(self, context: Context, input: CounselorNote) -> RPCResult[RpcAnswer]:
        return self._publish_decision(context, True, input.note)

    # dex:input field-name:note value-type:string source:user required:false description:"Reason for declining"
    @rpc(
        lock_attributes=(STATUS.lock(),),
        timeout=timedelta(seconds=10),
        action=Action(
            "Decline application",
            required_permission="adoption.decide",
            condition=when_attribute_matches(STATUS, AttributeMatch.equal_to(AWAITING_COUNSELOR)),
        ),
    )
    def decline_application(self, context: Context, input: CounselorNote) -> RPCResult[RpcAnswer]:
        return self._publish_decision(context, False, input.note)

    # dex:input field-name:reason value-type:string source:user required:false description:"Why the applicant withdraws"
    @rpc(
        lock_attributes=(STATUS.lock(),),
        timeout=timedelta(seconds=10),
        action=Action(
            "Withdraw application",
            required_permission="adoption.withdraw",
            condition=when_attribute_matches(
                STATUS,
                AttributeMatch.equal_to(AWAITING_HOME_VISIT),
                AttributeMatch.equal_to(AWAITING_COUNSELOR),
            ),
        ),
    )
    def withdraw_application_request(
        self, context: Context, input: WithdrawalRequest
    ) -> RPCResult[RpcAnswer]:
        status = STATUS.get(context)
        if status in _FINAL or status == WITHDRAWING:
            return RPCResult(RpcAnswer(False, status))  # decided or already withdrawing: no change
        # Not final yet: this wins over any decision or visit result still pending.
        STATUS.set(context, WITHDRAWING)
        WITHDRAWALS.publish(context, input.reason)
        return RPCResult(RpcAnswer(True, WITHDRAWING))

    @staticmethod
    def _publish_decision(context: Context, approved: bool, note: str) -> RPCResult[RpcAnswer]:
        status = STATUS.get(context)
        if status != AWAITING_COUNSELOR:
            return RPCResult(RpcAnswer(False, status))
        if note:
            DECISION_NOTE.set(context, note)
        COUNSELOR_DECISIONS.publish(context, approved)
        return RPCResult(RpcAnswer(True, status))
