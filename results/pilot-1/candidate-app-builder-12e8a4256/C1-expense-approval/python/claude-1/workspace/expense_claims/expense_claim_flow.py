"""Expense claim approval and reimbursement as one durable Dex Flow.

Flow ID = claim number. One Flow owns the whole lifecycle:

  ClassifyClaim -> (<= 500 USD) PayClaim
                -> (>  500 USD) AwaitManagerDecision --3 days--> AwaitFinanceDirectorDecision
  decision (RPC, serialized by the STATE lock) -> PayClaim | closed as rejected
"""

from dataclasses import dataclass
from datetime import timedelta
from typing import Callable

from dex import (
    Attribute,
    Channel,
    Context,
    Flow,
    PersistenceSchema,
    RetryPolicy,
    RPCResult,
    Step,
    StepDecision,
    StepList,
    StepMovement,
    StepOptions,
    Timer,
    Wait,
    go_to,
    graceful_complete,
    rpc,
)

from .payroll_service import PayrollPayment, pay_employee

AUTO_APPROVAL_LIMIT_CENTS = 500_00
MANAGER_DEADLINE = timedelta(days=3)

# Claim states.
PENDING_MANAGER = "PENDING_MANAGER_DECISION"
PENDING_FINANCE_DIRECTOR = "PENDING_FINANCE_DIRECTOR_DECISION"
APPROVED = "APPROVED"  # approved, reimbursement not yet confirmed
REJECTED = "REJECTED"
PAID = "PAID"

# Decision sources.
AUTOMATIC = "automatic"
MANAGER = "manager"
FINANCE_DIRECTOR = "finance_director"


@dataclass(frozen=True)
class ExpenseClaim:
    claim_number: str
    employee: str
    manager: str
    amount_cents: int  # US dollars, in cents
    description: str


@dataclass(frozen=True)
class ClaimDecision:
    source: str  # AUTOMATIC, MANAGER or FINANCE_DIRECTOR
    decided_by: str
    approved: bool
    comment: str = ""


@dataclass(frozen=True)
class DecisionRequest:
    decided_by: str
    approved: bool
    comment: str = ""


@dataclass(frozen=True)
class DecisionResult:
    accepted: bool
    reason: str  # "" when accepted, otherwise why the decision did not count
    state: str  # claim state after this call


CLAIM = Attribute("claim", ExpenseClaim)
STATE = Attribute("claim-state", str)
DECISION = Attribute("claim-decision", ClaimDecision)
PAYMENT_NUMBER = Attribute("payroll-payment-number", str)
MANAGER_DECIDED = Channel("manager-decided", bool)
FINANCE_DIRECTOR_DECIDED = Channel("finance-director-decided", bool)

_STATE_LOCK = (STATE.lock(),)


def _next_after_decision(claim: ExpenseClaim, state: str) -> StepDecision:
    if state == APPROVED:
        return go_to(PayClaim, claim)
    return graceful_complete(state)


# dex:group group-id:intake group-label:"Intake"
# dex:explanation text:"Approve claims up to 500 USD automatically; send larger claims to the manager."
class ClassifyClaim(Step[ExpenseClaim]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=_STATE_LOCK)

    def execute(self, context: Context, input: ExpenseClaim) -> StepDecision:
        if input.amount_cents <= AUTO_APPROVAL_LIMIT_CENTS:
            DECISION.set(context, ClaimDecision(AUTOMATIC, AUTOMATIC, True, "Within 500 USD limit"))
            STATE.set(context, APPROVED)
            return go_to(PayClaim, input)
        STATE.set(context, PENDING_MANAGER)
        return go_to(AwaitManagerDecision, input)


# dex:group group-id:manager group-label:"Manager decision"
# dex:explanation text:"Wait up to 3 days for the manager, then escalate to the finance director."
class AwaitManagerDecision(Step[ExpenseClaim]):
    def __init__(self, deadline: timedelta) -> None:
        self._deadline = deadline

    def wait_for(self, context: Context, input: ExpenseClaim) -> Wait:
        return Wait.any_of(MANAGER_DECIDED.for_one(), Timer.by_duration(self._deadline))

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=_STATE_LOCK)

    def execute(self, context: Context, input: ExpenseClaim) -> StepDecision:
        # Decide from the locked state, not from which condition woke the Step:
        # a decision RPC and the deadline may fire together, and the lock orders them.
        state = STATE.get(context)
        if state == PENDING_MANAGER:
            STATE.set(context, PENDING_FINANCE_DIRECTOR)
            return go_to(AwaitFinanceDirectorDecision, input)
        return _next_after_decision(input, state)


# dex:group group-id:finance group-label:"Finance director decision"
# dex:explanation text:"Wait without a deadline for the finance director to approve or reject."
class AwaitFinanceDirectorDecision(Step[ExpenseClaim]):
    def wait_for(self, context: Context, input: ExpenseClaim) -> Wait:
        return Wait.until(FINANCE_DIRECTOR_DECIDED.for_one())

    def execute(self, context: Context, input: ExpenseClaim) -> StepDecision:
        return _next_after_decision(input, STATE.get(context))


# dex:group group-id:payment group-label:"Reimbursement"
# dex:explanation text:"Pay the approved claim through payroll, once, using the claim number as the payment reference."
class PayClaim(Step[ExpenseClaim]):
    def __init__(self, pay: Callable[[str, str, int], PayrollPayment]) -> None:
        self._pay = pay

    def get_step_options(self) -> StepOptions:
        # Payroll may time out after paying or be down for hours. Retry with the
        # same reference (idempotent at payroll), capped at 5 minutes between tries,
        # for up to 3 days.
        return StepOptions(
            execute_method_timeout=timedelta(seconds=60),
            execute_retry=RetryPolicy(
                initial_interval=timedelta(seconds=5),
                backoff_coefficient=2.0,
                maximum_interval=timedelta(minutes=5),
                total_duration=timedelta(days=3),
            ),
            execute_lock_attributes=_STATE_LOCK,
        )

    def execute(self, context: Context, input: ExpenseClaim) -> StepDecision:
        if STATE.get(context) == PAID:  # an earlier attempt already committed
            return graceful_complete(PAYMENT_NUMBER.get(context))
        payment = self._pay(input.claim_number, input.employee, input.amount_cents)
        PAYMENT_NUMBER.set(context, payment.payment_number)
        STATE.set(context, PAID)
        return graceful_complete(payment.payment_number)


class ExpenseClaimFlow(Flow[ExpenseClaim]):
    def __init__(
        self,
        pay: Callable[[str, str, int], PayrollPayment] = pay_employee,
        manager_deadline: timedelta = MANAGER_DEADLINE,
    ) -> None:
        self.classify_claim = ClassifyClaim()
        self.await_manager_decision = AwaitManagerDecision(manager_deadline)
        self.await_finance_director_decision = AwaitFinanceDirectorDecision()
        self.pay_claim = PayClaim(pay)

    def get_steps(self) -> StepList[ExpenseClaim]:
        return StepList.start_step(self.classify_claim).other_steps(
            self.await_manager_decision,
            self.await_finance_director_decision,
            self.pay_claim,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            CLAIM, STATE, DECISION, PAYMENT_NUMBER, MANAGER_DECIDED, FINANCE_DIRECTOR_DECIDED
        )

    @rpc(timeout=timedelta(seconds=10), lock_attributes=_STATE_LOCK)
    def decide_as_manager(self, context: Context, request: DecisionRequest) -> RPCResult[DecisionResult]:
        claim = CLAIM.get(context)
        state = STATE.get(context)
        if request.decided_by != claim.manager:
            return RPCResult(DecisionResult(False, "NOT_THE_CLAIMANT_MANAGER", state))
        if state != PENDING_MANAGER:
            reason = "ESCALATED_TO_FINANCE_DIRECTOR" if state == PENDING_FINANCE_DIRECTOR else "ALREADY_DECIDED"
            return RPCResult(DecisionResult(False, reason, state))
        new_state = APPROVED if request.approved else REJECTED
        DECISION.set(context, ClaimDecision(MANAGER, request.decided_by, request.approved, request.comment))
        STATE.set(context, new_state)
        MANAGER_DECIDED.publish(context, request.approved)
        return RPCResult(DecisionResult(True, "", new_state))

    @rpc(timeout=timedelta(seconds=10), lock_attributes=_STATE_LOCK)
    def decide_as_finance_director(
        self, context: Context, request: DecisionRequest
    ) -> RPCResult[DecisionResult]:
        state = STATE.get(context)
        if state != PENDING_FINANCE_DIRECTOR:
            reason = "NOT_YET_ESCALATED" if state == PENDING_MANAGER else "ALREADY_DECIDED"
            return RPCResult(DecisionResult(False, reason, state))
        new_state = APPROVED if request.approved else REJECTED
        DECISION.set(context, ClaimDecision(FINANCE_DIRECTOR, request.decided_by, request.approved, request.comment))
        STATE.set(context, new_state)
        FINANCE_DIRECTOR_DECIDED.publish(context, request.approved)
        return RPCResult(DecisionResult(True, "", new_state))
