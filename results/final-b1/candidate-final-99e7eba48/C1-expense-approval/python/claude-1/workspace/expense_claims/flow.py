"""Expense claim approval and reimbursement as one Dex Flow."""

from dataclasses import dataclass
from datetime import timedelta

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
    StepOptions,
    Timer,
    Wait,
    go_to,
    graceful_complete,
    rpc,
)

from expense_claims.services import PayrollService

AUTO_APPROVAL_LIMIT_CENTS = 500_00
MANAGER_DEADLINE = timedelta(days=3)
PAYROLL_RETRY_DELAY = timedelta(minutes=15)

# Claim statuses (STATUS) and who must decide (PENDING_DECIDER).
STATUS_AWAITING_MANAGER = "awaiting-manager"
STATUS_AWAITING_FINANCE_DIRECTOR = "awaiting-finance-director"
STATUS_APPROVED = "approved"
STATUS_REJECTED = "rejected"
STATUS_PAID = "paid"

DECIDER_MANAGER = "manager"
DECIDER_FINANCE_DIRECTOR = "finance-director"
DECIDER_NONE = "none"  # nobody: a decision was accepted, or the claim is closed

ROLE_AUTOMATIC = "automatic"


@dataclass(frozen=True)
class ClaimRequest:
    claim_number: str
    employee: str
    manager: str
    amount_cents: int  # US dollars in cents
    description: str


@dataclass(frozen=True)
class ClaimDecision:
    decided_by_role: str  # "manager", "finance-director", or "automatic"
    decider: str
    approved: bool
    comment: str | None = None


@dataclass(frozen=True)
class DecisionRequest:
    decider: str
    approved: bool
    comment: str | None = None


@dataclass(frozen=True)
class DecisionReceipt:
    accepted: bool
    reason: str


@dataclass(frozen=True)
class ApprovedClaim:
    claim_number: str
    employee: str
    amount_cents: int


@dataclass(frozen=True)
class ClaimOutcome:
    claim_number: str
    status: str
    payment_number: str | None = None


CLAIM = Attribute("claim", ClaimRequest)
STATUS = Attribute("claim-status", str)
PENDING_DECIDER = Attribute("pending-decider", str)
DECISION = Attribute("claim-decision", ClaimDecision)
PAYMENT_NUMBER = Attribute("payroll-payment-number", str)
PAYROLL_STATE = Attribute("payroll-state", str)

MANAGER_DECISIONS = Channel("manager-decisions", ClaimDecision)
FINANCE_DIRECTOR_DECISIONS = Channel("finance-director-decisions", ClaimDecision)


# dex:group group-id:decision group-label:"Decision"
# dex:explanation text:"Approve small claims automatically and send larger ones to the manager."
class ReviewClaim(Step[ClaimRequest]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(PENDING_DECIDER.lock(),))

    def execute(self, context: Context, input: ClaimRequest) -> StepDecision:
        CLAIM.set(context, input)
        if input.amount_cents <= AUTO_APPROVAL_LIMIT_CENTS:
            DECISION.set(context, ClaimDecision(ROLE_AUTOMATIC, "system", True, None))
            PENDING_DECIDER.set(context, DECIDER_NONE)
            STATUS.set(context, STATUS_APPROVED)
            return go_to(
                ReimburseClaim,
                ApprovedClaim(input.claim_number, input.employee, input.amount_cents),
            )
        PENDING_DECIDER.set(context, DECIDER_MANAGER)
        STATUS.set(context, STATUS_AWAITING_MANAGER)
        return go_to(AwaitManagerDecision, input)


# dex:group group-id:decision group-label:"Decision"
# dex:explanation text:"Wait three days for the manager's decision, then escalate to the finance director."
class AwaitManagerDecision(Step[ClaimRequest]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(PENDING_DECIDER.lock(),))

    def wait_for(self, context: Context, input: ClaimRequest) -> Wait:
        # The decision is declared first, so it wins when both are ready.
        return Wait.any_of(MANAGER_DECISIONS.for_one(), Timer.by_duration(MANAGER_DEADLINE))

    def execute(self, context: Context, input: ClaimRequest) -> StepDecision:
        if context.has_timer_fired():
            if PENDING_DECIDER.get(context) != DECIDER_MANAGER:
                # The manager's decision was accepted just before the deadline.
                # It is queued in the Channel, so wait again and consume it.
                return go_to(AwaitManagerDecision, input)
            PENDING_DECIDER.set(context, DECIDER_FINANCE_DIRECTOR)
            STATUS.set(context, STATUS_AWAITING_FINANCE_DIRECTOR)
            return go_to(AwaitFinanceDirectorDecision, input)
        if MANAGER_DECISIONS.results(context)[0].approved:
            STATUS.set(context, STATUS_APPROVED)
            return go_to(
                ReimburseClaim,
                ApprovedClaim(input.claim_number, input.employee, input.amount_cents),
            )
        STATUS.set(context, STATUS_REJECTED)
        return graceful_complete(ClaimOutcome(input.claim_number, STATUS_REJECTED))


# dex:group group-id:decision group-label:"Decision"
# dex:explanation text:"Wait without a deadline for the finance director's decision."
class AwaitFinanceDirectorDecision(Step[ClaimRequest]):
    def wait_for(self, context: Context, input: ClaimRequest) -> Wait:
        return Wait.until(FINANCE_DIRECTOR_DECISIONS.for_one())

    def execute(self, context: Context, input: ClaimRequest) -> StepDecision:
        if FINANCE_DIRECTOR_DECISIONS.results(context)[0].approved:
            STATUS.set(context, STATUS_APPROVED)
            return go_to(
                ReimburseClaim,
                ApprovedClaim(input.claim_number, input.employee, input.amount_cents),
            )
        STATUS.set(context, STATUS_REJECTED)
        return graceful_complete(ClaimOutcome(input.claim_number, STATUS_REJECTED))


# dex:group group-id:payment group-label:"Payment"
# dex:explanation text:"Reimburse the employee through payroll once, using the claim number as the payment reference."
class ReimburseClaim(Step[ApprovedClaim]):
    def __init__(self, payroll: PayrollService) -> None:
        self._payroll = payroll

    def get_step_options(self) -> StepOptions:
        return (
            StepOptions(
                execute_method_timeout=timedelta(minutes=2),
                execute_retry=RetryPolicy(
                    maximum_attempts=4,
                    initial_interval=timedelta(seconds=5),
                    maximum_interval=timedelta(minutes=2),
                    total_duration=timedelta(minutes=20),
                ),
            ).on_execute_failure_proceed_to(WaitBeforePayrollRetry)
        )

    def execute(self, context: Context, input: ApprovedClaim) -> StepDecision:
        # The reference is stable for the claim, so a repeat after a timeout that
        # already paid, or after a Worker crash, is the same payment.
        receipt = self._payroll.reimburse(
            reference=f"expense-claim-{input.claim_number}",
            employee=input.employee,
            amount_cents=input.amount_cents,
        )
        PAYMENT_NUMBER.set(context, receipt.payment_number)
        PAYROLL_STATE.set(context, "paid")
        STATUS.set(context, STATUS_PAID)
        return graceful_complete(
            ClaimOutcome(input.claim_number, STATUS_PAID, receipt.payment_number)
        )


# dex:group group-id:payment group-label:"Payment"
# dex:explanation text:"Wait while payroll is unavailable, then try the reimbursement again."
class WaitBeforePayrollRetry(Step[ApprovedClaim]):
    def wait_for(self, context: Context, input: ApprovedClaim) -> Wait:
        PAYROLL_STATE.set(context, "payroll-unavailable-retrying")
        return Wait.until(Timer.by_duration(PAYROLL_RETRY_DELAY))

    def execute(self, context: Context, input: ApprovedClaim) -> StepDecision:
        return go_to(ReimburseClaim, input)


class ExpenseClaimFlow(Flow[ClaimRequest]):
    def __init__(self, payroll: PayrollService) -> None:
        self.review_claim = ReviewClaim()
        self.await_manager_decision = AwaitManagerDecision()
        self.await_finance_director_decision = AwaitFinanceDirectorDecision()
        self.reimburse_claim = ReimburseClaim(payroll)
        self.wait_before_payroll_retry = WaitBeforePayrollRetry()

    def get_steps(self) -> StepList[ClaimRequest]:
        return StepList.start_step(self.review_claim).other_steps(
            self.await_manager_decision,
            self.await_finance_director_decision,
            self.reimburse_claim,
            self.wait_before_payroll_retry,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            CLAIM,
            STATUS,
            PENDING_DECIDER,
            DECISION,
            PAYMENT_NUMBER,
            PAYROLL_STATE,
            MANAGER_DECISIONS,
            FINANCE_DIRECTOR_DECISIONS,
        )

    @rpc(lock_attributes=(PENDING_DECIDER.lock(),))
    def decide_as_manager(self, context: Context, request: DecisionRequest) -> RPCResult[DecisionReceipt]:
        # Under the PENDING_DECIDER lock only one decision is ever accepted.
        pending = PENDING_DECIDER.get(context)
        if pending == DECIDER_FINANCE_DIRECTOR:
            return RPCResult(DecisionReceipt(False, "The claim moved to the finance director; the manager's decision no longer counts."))
        if pending != DECIDER_MANAGER:
            return RPCResult(DecisionReceipt(False, "The claim is not waiting for a manager decision, or a decision was already accepted."))
        claim = CLAIM.get(context)
        if request.decider != claim.manager:
            return RPCResult(DecisionReceipt(False, "Only the employee's manager may decide this claim."))
        decision = ClaimDecision(DECIDER_MANAGER, request.decider, request.approved, request.comment)
        DECISION.set(context, decision)
        PENDING_DECIDER.set(context, DECIDER_NONE)
        MANAGER_DECISIONS.publish(context, decision)
        return RPCResult(DecisionReceipt(True, "Decision accepted."))

    @rpc(lock_attributes=(PENDING_DECIDER.lock(),))
    def decide_as_finance_director(self, context: Context, request: DecisionRequest) -> RPCResult[DecisionReceipt]:
        pending = PENDING_DECIDER.get(context)
        if pending == DECIDER_MANAGER:
            return RPCResult(DecisionReceipt(False, "The claim has not reached the finance director yet."))
        if pending != DECIDER_FINANCE_DIRECTOR:
            return RPCResult(DecisionReceipt(False, "The claim is not waiting for a finance director decision, or a decision was already accepted."))
        decision = ClaimDecision(DECIDER_FINANCE_DIRECTOR, request.decider, request.approved, request.comment)
        DECISION.set(context, decision)
        PENDING_DECIDER.set(context, DECIDER_NONE)
        FINANCE_DIRECTOR_DECISIONS.publish(context, decision)
        return RPCResult(DecisionReceipt(True, "Decision accepted."))
