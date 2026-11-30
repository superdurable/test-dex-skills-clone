"""Expense claim approval and reimbursement as one durable Dex Flow."""

from __future__ import annotations

from dataclasses import dataclass, field, replace
from datetime import timedelta

from dex import (
    AsyncContext, Attribute, Channel, Context, Flow, PersistenceSchema, RetryPolicy,
    RPCResult, Step, StepDecision, StepList, StepOptions, Timer, Wait, go_to,
    graceful_complete, rpc,
)

from .services import PayrollService

AUTO_APPROVAL_LIMIT_CENTS = 500 * 100  # claims up to and including 500 USD
MANAGER_DEADLINE = timedelta(days=3)
MANAGER_TIMER_ID = "manager-deadline"

# Roles and statuses (plain strings keep the stored JSON readable).
MANAGER = "manager"
FINANCE_DIRECTOR = "finance_director"
NOBODY = "none"
PENDING_MANAGER = "PENDING_MANAGER"
PENDING_FINANCE_DIRECTOR = "PENDING_FINANCE_DIRECTOR"
APPROVED = "APPROVED"
REJECTED = "REJECTED"


@dataclass(frozen=True)
class ClaimRequest:
    """Business facts supplied by the caller. The Flow decides everything else."""

    claim_number: str
    employee: str
    manager: str
    amount_cents: int
    description: str


@dataclass(frozen=True)
class ClaimDecision:
    role: str  # MANAGER or FINANCE_DIRECTOR
    actor: str
    approved: bool
    comment: str = ""


@dataclass(frozen=True)
class ClaimState:
    claim_number: str
    employee: str
    manager: str
    amount_cents: int
    description: str
    status: str
    pending_decider: str  # MANAGER, FINANCE_DIRECTOR or NOBODY
    auto_approved: bool = False
    decision: ClaimDecision | None = None  # the one decision that counted
    escalated: bool = False


@dataclass(frozen=True)
class DecisionRequest:
    role: str
    actor: str
    approve: bool
    comment: str = ""


@dataclass(frozen=True)
class DecisionResult:
    accepted: bool
    reason: str
    status: str


@dataclass(frozen=True)
class PaymentRequest:
    claim_number: str
    employee: str
    amount_cents: int


CLAIM = Attribute("claim", ClaimState)
PAYMENT_NUMBER = Attribute("payment-number", str)  # written only by PayClaim
PAYMENT_ISSUE = Attribute("payment-issue", str)  # written only by the payment steps
MANAGER_DECIDED = Channel("manager-decided", type(None))
DIRECTOR_DECIDED = Channel("finance-director-decided", type(None))
PAYMENT_RETRY = Channel("payment-retry-requested", type(None))


def payroll_reference(claim_number: str) -> str:
    """Stable idempotency reference: every attempt of one claim's payment uses it."""
    return f"expense-claim-{claim_number}"


# dex:group group-id:intake group-label:"Intake"
# dex:explanation text:"Approve claims up to 500 USD automatically; send larger ones to the manager."
class EvaluateClaim(Step[ClaimRequest]):
    def execute(self, context: Context, input: ClaimRequest) -> StepDecision:
        auto = input.amount_cents <= AUTO_APPROVAL_LIMIT_CENTS
        CLAIM.set(
            context,
            ClaimState(
                claim_number=input.claim_number,
                employee=input.employee,
                manager=input.manager,
                amount_cents=input.amount_cents,
                description=input.description,
                status=APPROVED if auto else PENDING_MANAGER,
                pending_decider=NOBODY if auto else MANAGER,
                auto_approved=auto,
            ),
        )
        if auto:
            return go_to(PayClaim, PaymentRequest(input.claim_number, input.employee, input.amount_cents))
        return go_to(AwaitManagerDecision, input)


# dex:group group-id:approval group-label:"Approval"
# dex:explanation text:"Wait up to 3 days for the manager; on timeout move the claim to the finance director."
class AwaitManagerDecision(Step[ClaimRequest]):
    def wait_for(self, context: Context, input: ClaimRequest) -> Wait:
        return Wait.any_of(MANAGER_DECIDED.for_one(), Timer.by_duration(MANAGER_DEADLINE, condition_id=MANAGER_TIMER_ID))

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(CLAIM.lock(),))

    def execute(self, context: Context, input: ClaimRequest) -> StepDecision:
        # The locked state, not the wake-up reason, is the authority: a manager decision
        # accepted before this commit still counts, even if the timer also fired.
        state = CLAIM.get(context)
        if state.status == APPROVED:
            return go_to(PayClaim, PaymentRequest(input.claim_number, input.employee, input.amount_cents))
        if state.status == REJECTED:
            return graceful_complete("rejected by manager")
        CLAIM.set(
            context,
            replace(state, status=PENDING_FINANCE_DIRECTOR, pending_decider=FINANCE_DIRECTOR, escalated=True),
        )
        return go_to(AwaitFinanceDirectorDecision, input)


# dex:group group-id:approval group-label:"Approval"
# dex:explanation text:"Wait without a deadline for the finance director's decision."
class AwaitFinanceDirectorDecision(Step[ClaimRequest]):
    def wait_for(self, context: Context, input: ClaimRequest) -> Wait:
        return Wait.until(DIRECTOR_DECIDED.for_one())

    def execute(self, context: Context, input: ClaimRequest) -> StepDecision:
        state = CLAIM.get(context)
        if state.status == APPROVED:
            return go_to(PayClaim, PaymentRequest(input.claim_number, input.employee, input.amount_cents))
        return graceful_complete("rejected by finance director")


# dex:group group-id:payment group-label:"Payment"
# dex:explanation text:"Reimburse through payroll with a fixed reference so a repeat call never pays twice."
class PayClaim(Step[PaymentRequest]):
    def __init__(self, payroll: PayrollService) -> None:
        self.payroll = payroll

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=2),
            # Payroll may be down for hours: back off up to 10 minutes, keep trying for 3 days.
            execute_retry=RetryPolicy(
                initial_interval=timedelta(seconds=10),
                backoff_coefficient=2.0,
                maximum_interval=timedelta(minutes=10),
                total_duration=timedelta(days=3),
            ),
        ).on_execute_failure_proceed_to(RecoverPayment)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: PaymentRequest
    ) -> StepDecision:
        # A timeout after payroll already paid just retries with the same reference.
        number = await self.payroll.reimburse(
            payroll_reference(input.claim_number), input.employee, input.amount_cents
        )
        PAYMENT_NUMBER.set(context, number)
        PAYMENT_ISSUE.delete(context)
        return graceful_complete(number)


# dex:group group-id:payment group-label:"Payment"
# dex:explanation text:"Payroll stayed unavailable; wait for finance to ask for another payment attempt."
class RecoverPayment(Step[PaymentRequest]):
    def wait_for(self, context: Context, input: PaymentRequest) -> Wait:
        PAYMENT_ISSUE.set(context, "Payroll unavailable; waiting for a retry request")
        return Wait.until(PAYMENT_RETRY.for_one())

    def execute(self, context: Context, input: PaymentRequest) -> StepDecision:
        return go_to(PayClaim, input)


class ExpenseClaimFlow(Flow[ClaimRequest]):
    def __init__(self, payroll: PayrollService) -> None:
        self.evaluate_claim = EvaluateClaim()
        self.await_manager = AwaitManagerDecision()
        self.await_director = AwaitFinanceDirectorDecision()
        self.pay_claim = PayClaim(payroll)
        self.recover_payment = RecoverPayment()

    def get_steps(self) -> StepList[ClaimRequest]:
        return StepList.start_step(self.evaluate_claim).other_steps(
            self.await_manager, self.await_director, self.pay_claim, self.recover_payment
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            CLAIM, PAYMENT_NUMBER, PAYMENT_ISSUE, MANAGER_DECIDED, DIRECTOR_DECIDED, PAYMENT_RETRY
        )

    # The lock makes concurrent deciders (and the escalation Step) take turns on CLAIM,
    # so exactly one decision is accepted and every other caller gets accepted=False.
    @rpc(timeout=timedelta(seconds=10), lock_attributes=(CLAIM.lock(),))
    def submit_claim_decision(self, context: Context, request: DecisionRequest) -> RPCResult[DecisionResult]:
        state = CLAIM.get(context)

        def refuse(reason: str) -> RPCResult[DecisionResult]:
            return RPCResult(DecisionResult(False, reason, state.status))

        if request.role not in (MANAGER, FINANCE_DIRECTOR):
            return refuse(f"unknown role {request.role!r}")
        if state.pending_decider != request.role:
            if state.pending_decider == NOBODY:
                return refuse(f"claim is already {state.status}; decision not accepted")
            return refuse(f"claim is waiting for the {state.pending_decider}; decision not accepted")
        if request.role == MANAGER and request.actor != state.manager:
            return refuse("only the employee's manager can decide at this stage")
        decision = ClaimDecision(request.role, request.actor, request.approve, request.comment)
        status = APPROVED if request.approve else REJECTED
        CLAIM.set(context, replace(state, status=status, pending_decider=NOBODY, decision=decision))
        (MANAGER_DECIDED if request.role == MANAGER else DIRECTOR_DECIDED).publish(context, None)
        return RPCResult(DecisionResult(True, "decision accepted", status))

    @rpc(timeout=timedelta(seconds=10))
    def request_payment_retry(self, context: Context) -> RPCResult[None]:
        PAYMENT_RETRY.publish(context, None)
        return RPCResult(None)
