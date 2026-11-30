"""ExpenseClaimFlow: one durable run per expense claim.

Lifecycle: review -> (auto-approve | manager decision, 3 days) ->
(finance director decision, no deadline) -> reimburse through payroll once.
"""

import asyncio
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    AsyncContext,
    Attribute,
    Channel,
    Context,
    Flow,
    PersistenceSchema,
    RPCResult,
    RetryPolicy,
    Step,
    StepDecision,
    StepList,
    StepOptions,
    Timer,
    Wait,
    force_fail,
    go_to,
    graceful_complete,
    rpc,
)

from .payroll import PayrollService

AUTO_APPROVAL_LIMIT_CENTS = 500 * 100  # claims up to and including 500 USD
MANAGER_DEADLINE = timedelta(days=3)
MANAGER_DEADLINE_TIMER_ID = "manager-deadline"
PAYROLL_CALL_TIMEOUT = timedelta(seconds=30)

# Claim statuses
PENDING_MANAGER = "PENDING_MANAGER"
PENDING_FINANCE_DIRECTOR = "PENDING_FINANCE_DIRECTOR"
APPROVED = "APPROVED"
REJECTED = "REJECTED"
PAID = "PAID"

# Who a decision comes from
DECIDER_MANAGER = "MANAGER"
DECIDER_FINANCE_DIRECTOR = "FINANCE_DIRECTOR"
DECIDER_AUTOMATIC = "AUTOMATIC"


@dataclass(frozen=True)
class ClaimSubmission:
    claim_number: str
    employee: str
    manager: str
    amount_cents: int
    description: str


@dataclass(frozen=True)
class DecisionRecord:
    decided_by: str  # MANAGER, FINANCE_DIRECTOR or AUTOMATIC
    approver: str
    approved: bool
    comment: str | None = None


@dataclass(frozen=True)
class ClaimDecision:
    decided_by: str  # MANAGER or FINANCE_DIRECTOR
    approver: str
    approved: bool
    comment: str | None = None


@dataclass(frozen=True)
class DecisionOutcome:
    accepted: bool
    reason: str
    status: str


CLAIM = Attribute("claim", ClaimSubmission)
STATUS = Attribute("claim-status", str)
DECISION = Attribute("claim-decision", DecisionRecord)
PAYMENT_NUMBER = Attribute("payroll-payment-number", str)
MANAGER_DECISIONS = Channel("manager-decisions", str)
FINANCE_DIRECTOR_DECISIONS = Channel("finance-director-decisions", str)
REIMBURSEMENT_RETRIES = Channel("reimbursement-retries", str)


# dex:group group-id:review group-label:"Review"
# dex:explanation text:"Approve claims up to 500 USD automatically and route larger claims to the manager."
class ReviewClaim(Step[ClaimSubmission]):
    def execute(self, context: Context, input: ClaimSubmission) -> StepDecision:
        if input.amount_cents <= 0:
            return force_fail("claim amount must be positive")
        CLAIM.set(context, input)
        if input.amount_cents <= AUTO_APPROVAL_LIMIT_CENTS:
            STATUS.set(context, APPROVED)
            DECISION.set(
                context, DecisionRecord(DECIDER_AUTOMATIC, "system", True, "within automatic limit")
            )
            return go_to(ReimburseClaim, input.claim_number)
        STATUS.set(context, PENDING_MANAGER)
        return go_to(AwaitManagerDecision, input.claim_number)


# dex:group group-id:decision group-label:"Decision"
# dex:explanation text:"Wait up to 3 days for the manager, then escalate to the finance director."
class AwaitManagerDecision(Step[str]):
    def get_step_options(self) -> StepOptions:
        # Same lock as decide_claim: the deadline and a decision cannot both win.
        return StepOptions(execute_lock_attributes=(STATUS.lock(),))

    def wait_for(self, context: Context, input: str) -> Wait:
        return Wait.any_of(
            MANAGER_DECISIONS.for_one(),
            Timer.by_duration(MANAGER_DEADLINE, condition_id=MANAGER_DEADLINE_TIMER_ID),
        )

    def execute(self, context: Context, input: str) -> StepDecision:
        status = STATUS.get(context)
        if status == APPROVED:
            return go_to(ReimburseClaim, input)
        if status == REJECTED:
            return graceful_complete(REJECTED)
        if context.has_timer_fired():
            STATUS.set(context, PENDING_FINANCE_DIRECTOR)
            return go_to(AwaitFinanceDirectorDecision, input)
        return go_to(AwaitManagerDecision, input)


# dex:group group-id:decision group-label:"Decision"
# dex:explanation text:"Wait without a deadline for the finance director to approve or reject."
class AwaitFinanceDirectorDecision(Step[str]):
    def wait_for(self, context: Context, input: str) -> Wait:
        return Wait.until(FINANCE_DIRECTOR_DECISIONS.for_one())

    def execute(self, context: Context, input: str) -> StepDecision:
        if STATUS.get(context) == APPROVED:
            return go_to(ReimburseClaim, input)
        return graceful_complete(REJECTED)


# dex:group group-id:payment group-label:"Payment"
# dex:explanation text:"Reimburse the employee through payroll once, using a stable payment reference."
class ReimburseClaim(Step[str]):
    def __init__(self, payroll: PayrollService) -> None:
        self.payroll = payroll

    def get_step_options(self) -> StepOptions:
        # Payroll can be down for hours: retry with capped backoff for up to two
        # days, then wait for a person (PaymentNeedsAttention). Every retry
        # reuses the same payroll reference, so a paid-but-timed-out call is safe.
        return StepOptions(
            execute_method_timeout=timedelta(minutes=2),
            execute_retry=RetryPolicy(
                initial_interval=timedelta(seconds=30),
                backoff_coefficient=2.0,
                maximum_interval=timedelta(minutes=15),
                total_duration=timedelta(days=2),
            ),
        ).on_execute_failure_proceed_to(PaymentNeedsAttention)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: str
    ) -> StepDecision:
        claim = CLAIM.get(context)
        receipt = await asyncio.wait_for(
            self.payroll.pay(
                reference=f"expense-claim-{claim.claim_number}",
                employee=claim.employee,
                amount_cents=claim.amount_cents,
            ),
            PAYROLL_CALL_TIMEOUT.total_seconds(),
        )
        PAYMENT_NUMBER.set(context, receipt.payment_number)
        STATUS.set(context, PAID)
        return graceful_complete(receipt.payment_number)


# dex:group group-id:payment group-label:"Payment"
# dex:explanation text:"Wait for an operator to retry the reimbursement after payroll kept failing."
class PaymentNeedsAttention(Step[str]):
    def wait_for(self, context: Context, input: str) -> Wait:
        return Wait.until(REIMBURSEMENT_RETRIES.for_one())

    def execute(self, context: Context, input: str) -> StepDecision:
        return go_to(ReimburseClaim, input)


class ExpenseClaimFlow(Flow[ClaimSubmission]):
    def __init__(self, payroll: PayrollService) -> None:
        self.review_claim = ReviewClaim()
        self.await_manager_decision = AwaitManagerDecision()
        self.await_finance_director_decision = AwaitFinanceDirectorDecision()
        self.reimburse_claim = ReimburseClaim(payroll)
        self.payment_needs_attention = PaymentNeedsAttention()

    def get_steps(self) -> StepList[ClaimSubmission]:
        return StepList.start_step(self.review_claim).other_steps(
            self.await_manager_decision,
            self.await_finance_director_decision,
            self.reimburse_claim,
            self.payment_needs_attention,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            CLAIM,
            STATUS,
            DECISION,
            PAYMENT_NUMBER,
            MANAGER_DECISIONS,
            FINANCE_DIRECTOR_DECISIONS,
            REIMBURSEMENT_RETRIES,
        )

    @rpc(timeout=timedelta(seconds=10), lock_attributes=(STATUS.lock(),))
    def decide_claim(self, context: Context, request: ClaimDecision) -> RPCResult[DecisionOutcome]:
        """Accept at most one decision. Later or unauthorized ones are not accepted."""
        status = STATUS.get(context)
        claim = CLAIM.get(context)
        if status is None or claim is None:
            return RPCResult(DecisionOutcome(False, "claim is not open for decisions yet", ""))
        if request.decided_by == DECIDER_MANAGER:
            if request.approver != claim.manager:
                return RPCResult(DecisionOutcome(False, "approver is not the claim's manager", status))
            if status != PENDING_MANAGER:
                reason = (
                    "claim was escalated to the finance director"
                    if status == PENDING_FINANCE_DIRECTOR
                    else "claim was already decided or needs no manager decision"
                )
                return RPCResult(DecisionOutcome(False, reason, status))
            channel = MANAGER_DECISIONS
        elif request.decided_by == DECIDER_FINANCE_DIRECTOR:
            if status != PENDING_FINANCE_DIRECTOR:
                reason = (
                    "claim is still with the manager"
                    if status == PENDING_MANAGER
                    else "claim was already decided or needs no finance director decision"
                )
                return RPCResult(DecisionOutcome(False, reason, status))
            channel = FINANCE_DIRECTOR_DECISIONS
        else:
            return RPCResult(DecisionOutcome(False, "unknown decision source", status))
        new_status = APPROVED if request.approved else REJECTED
        DECISION.set(
            context,
            DecisionRecord(request.decided_by, request.approver, request.approved, request.comment),
        )
        STATUS.set(context, new_status)
        channel.publish(context, request.decided_by)
        return RPCResult(DecisionOutcome(True, "decision accepted", new_status))

    @rpc(timeout=timedelta(seconds=10))
    def retry_reimbursement(self, context: Context) -> None:
        REIMBURSEMENT_RETRIES.publish(context, "retry")
