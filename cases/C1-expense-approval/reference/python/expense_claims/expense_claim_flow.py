"""ExpenseClaimFlow: approve a claim (automatically, by the manager, or by the finance director) and pay it once."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import timedelta

from dex import (
    Attribute,
    Channel,
    Context,
    Flow,
    PersistenceSchema,
    RetryPolicy,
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

from expense_claims.payroll_service import PayrollServiceClient

AUTO_APPROVAL_LIMIT_USD = 500.0
MANAGER_DECISION_DEADLINE = timedelta(days=3)
AWAITING_MANAGER = "awaiting-manager"
AWAITING_FINANCE_DIRECTOR = "awaiting-finance-director"
MANAGER = "manager"
FINANCE_DIRECTOR = "finance-director"


@dataclass(frozen=True)
class ExpenseClaim:
    claim_number: str
    employee: str
    manager: str
    amount_usd: float
    description: str


@dataclass(frozen=True)
class ClaimDecisionRequest:
    decider: str
    comment: str = ""


@dataclass(frozen=True)
class ClaimDecision:
    approved: bool
    decider: str
    comment: str


CLAIM_STATUS = Attribute("claim-status", str)
PAYMENT_NUMBER = Attribute("payment-number", str)
DECISION_COMMENT = Attribute("decision-comment", str)
CLAIM_DECISIONS = Channel("claim-decisions", ClaimDecision)


class ClaimNotAwaitingDeciderError(ValueError):
    """Raised when a decision comes from someone who is not the current decider."""


# dex:group group-id:intake group-label:"Intake"
# dex:explanation text:"Approve small claims automatically and send larger ones to the manager."
class CheckClaim(Step[ExpenseClaim]):
    def execute(self, context: Context, input: ExpenseClaim) -> StepDecision:
        if input.amount_usd <= AUTO_APPROVAL_LIMIT_USD:
            CLAIM_STATUS.set(context, "approved")
            return go_to(ReimburseClaim, input)
        CLAIM_STATUS.set(context, AWAITING_MANAGER)
        return go_to(AwaitManagerDecision, input)


# dex:group group-id:approval group-label:"Approval"
# dex:explanation text:"Wait for the manager's decision, or escalate after 3 days."
class AwaitManagerDecision(Step[ExpenseClaim]):
    def get_step_options(self) -> StepOptions:
        # The status lock orders this execute against the decision RPCs.
        return StepOptions(execute_lock_attributes=(CLAIM_STATUS.lock(),))

    def wait_for(self, context: Context, input: ExpenseClaim) -> Wait:
        return Wait.any_of(CLAIM_DECISIONS.for_one(), Timer.by_duration(MANAGER_DECISION_DEADLINE))

    def execute(self, context: Context, input: ExpenseClaim) -> StepDecision:
        if context.has_timer_fired():
            if CLAIM_STATUS.get(context) != AWAITING_MANAGER:
                # A decision was accepted just as the deadline passed; take it from the Channel.
                return go_to(AwaitManagerDecision, input)
            CLAIM_STATUS.set(context, AWAITING_FINANCE_DIRECTOR)
            return go_to(AwaitDirectorDecision, input)
        decision = CLAIM_DECISIONS.results(context)[0]
        DECISION_COMMENT.set(context, decision.comment)
        if decision.approved:
            return go_to(ReimburseClaim, input)
        return go_to(CloseRejectedClaim, input)


# dex:group group-id:approval group-label:"Approval"
# dex:explanation text:"Wait for the finance director's decision, with no deadline."
class AwaitDirectorDecision(Step[ExpenseClaim]):
    def wait_for(self, context: Context, input: ExpenseClaim) -> Wait:
        return Wait.until(CLAIM_DECISIONS.for_one())

    def execute(self, context: Context, input: ExpenseClaim) -> StepDecision:
        decision = CLAIM_DECISIONS.results(context)[0]
        DECISION_COMMENT.set(context, decision.comment)
        if decision.approved:
            return go_to(ReimburseClaim, input)
        return go_to(CloseRejectedClaim, input)


# dex:group group-id:payment group-label:"Payment"
# dex:explanation text:"Reimburse the claim through payroll, once per claim."
class ReimburseClaim(Step[ExpenseClaim]):
    def __init__(self, payroll: PayrollServiceClient) -> None:
        self.payroll = payroll

    def get_step_options(self) -> StepOptions:
        # Payroll can be down for hours; keep trying for a day.
        retry = RetryPolicy(
            initial_interval=timedelta(seconds=30),
            backoff_coefficient=2.0,
            maximum_interval=timedelta(minutes=30),
            total_duration=timedelta(days=1),
        )
        return StepOptions(execute_retry=retry)

    def execute(self, context: Context, input: ExpenseClaim) -> StepDecision:
        issued = self.payroll.reimburse(
            input.claim_number, input.employee, input.amount_usd, f"reimburse-{context.flow_id}"
        )
        PAYMENT_NUMBER.set(context, issued)
        CLAIM_STATUS.set(context, "paid")
        return graceful_complete("paid")


# dex:group group-id:close group-label:"Close"
# dex:explanation text:"Close a rejected claim."
class CloseRejectedClaim(Step[ExpenseClaim]):
    def execute(self, context: Context, input: ExpenseClaim) -> StepDecision:
        return graceful_complete("rejected")


class ExpenseClaimFlow(Flow[ExpenseClaim]):
    def __init__(self, payroll: PayrollServiceClient) -> None:
        self.check_claim = CheckClaim()
        self.await_manager_decision = AwaitManagerDecision()
        self.await_director_decision = AwaitDirectorDecision()
        self.reimburse_claim = ReimburseClaim(payroll)
        self.close_rejected_claim = CloseRejectedClaim()

    def get_steps(self) -> StepList[ExpenseClaim]:
        return StepList.start_step(self.check_claim).other_steps(
            self.await_manager_decision,
            self.await_director_decision,
            self.reimburse_claim,
            self.close_rejected_claim,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(CLAIM_STATUS, PAYMENT_NUMBER, DECISION_COMMENT, CLAIM_DECISIONS)

    @rpc(lock_attributes=(CLAIM_STATUS.lock(),))
    def approve_claim(self, context: Context, input: ClaimDecisionRequest) -> None:
        record_decision(context, input, approved=True)

    @rpc(lock_attributes=(CLAIM_STATUS.lock(),))
    def reject_claim(self, context: Context, input: ClaimDecisionRequest) -> None:
        record_decision(context, input, approved=False)


def record_decision(context: Context, input: ClaimDecisionRequest, *, approved: bool) -> None:
    expected = AWAITING_MANAGER if input.decider == MANAGER else AWAITING_FINANCE_DIRECTOR
    if CLAIM_STATUS.get(context) != expected:
        raise ClaimNotAwaitingDeciderError(
            f"this claim is not waiting for a decision from the {input.decider}"
        )
    CLAIM_STATUS.set(context, "approved" if approved else "rejected")
    CLAIM_DECISIONS.publish(
        context, ClaimDecision(approved=approved, decider=input.decider, comment=input.comment.strip())
    )


CLAIM_NOT_AWAITING_DECIDER_ERROR_TYPE = (
    f"{ClaimNotAwaitingDeciderError.__module__}.{ClaimNotAwaitingDeciderError.__qualname__}"
)
