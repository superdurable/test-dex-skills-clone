"""Expense claim approval and reimbursement as one durable Dex Flow.

Lifecycle (one Flow per claim, Flow ID = "expense-claim-<claim number>"):

  ReviewClaim -- <= 500 USD --------------------------------> PayClaim
      |                                                          ^
      +-- > 500 USD --> AwaitManagerDecision --approved--------+
                            | rejected -> REJECTED (complete)
                            | 3 days without decision
                            v
                        AwaitFinanceDirectorDecision --approved--+
                            | rejected -> REJECTED (complete)

Decisions arrive only through the `submit_decision` RPC. The RPC holds a lock on
the claim Attribute, so concurrent decisions are serialized and only the first
valid one is recorded; later ones get `accepted=False`. The escalation Step takes
the same lock, so a late manager decision and the 3-day escalation cannot both win.
"""

from collections.abc import Callable
from dataclasses import dataclass, replace
from datetime import timedelta
from enum import Enum

from dex import (
    Attribute,
    Channel,
    Context,
    Flow,
    PersistenceSchema,
    RetryPolicy,
    RPCResult,
    StartFlowOptions,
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

AUTO_APPROVAL_LIMIT_CENTS = 500 * 100
MANAGER_DEADLINE = timedelta(days=3)


class ClaimStatus(str, Enum):
    SUBMITTED = "submitted"
    PENDING_MANAGER = "pending_manager"
    PENDING_FINANCE_DIRECTOR = "pending_finance_director"
    APPROVED = "approved"
    REJECTED = "rejected"
    PAID = "paid"


class DecisionSource(str, Enum):
    NONE = "none"
    AUTOMATIC = "automatic"
    MANAGER = "manager"
    FINANCE_DIRECTOR = "finance_director"


@dataclass(frozen=True)
class ClaimRequest:
    claim_number: str
    employee: str
    manager: str
    amount_cents: int
    description: str


@dataclass(frozen=True)
class ClaimState:
    """Everything an employee, manager, or finance director can see."""

    claim_number: str
    employee: str
    manager: str
    amount_cents: int
    description: str
    status: ClaimStatus = ClaimStatus.SUBMITTED
    decision_source: DecisionSource = DecisionSource.NONE
    decided_by: str = ""
    decision_comment: str = ""
    payment_number: str = ""  # set once paid


@dataclass(frozen=True)
class DecisionRequest:
    source: DecisionSource  # MANAGER or FINANCE_DIRECTOR
    decided_by: str
    approve: bool
    comment: str = ""


@dataclass(frozen=True)
class DecisionResult:
    accepted: bool
    reason: str
    status: ClaimStatus


CLAIM = Attribute("claim", ClaimState)
# Wake-up signal published only for an accepted decision. The decision itself is in CLAIM.
DECISION_RECORDED = Channel("decision-recorded", str)

_DECIDED = (ClaimStatus.APPROVED, ClaimStatus.REJECTED, ClaimStatus.PAID)


def claim_flow_id(claim_number: str) -> str:
    return f"expense-claim-{claim_number}"


def start_options(request: ClaimRequest) -> StartFlowOptions:
    """Stable identity; resubmitting the same claim number is idempotent. The initial
    state is visible to readers from the moment the start is accepted."""
    initial = ClaimState(
        claim_number=request.claim_number,
        employee=request.employee,
        manager=request.manager,
        amount_cents=request.amount_cents,
        description=request.description,
    )
    return StartFlowOptions(
        request_id=f"submit-{request.claim_number}",
        ignore_already_started=True,
    ).with_attribute(CLAIM, initial)


def _route_after_decision(state: ClaimState, request: ClaimRequest) -> StepDecision:
    if state.status in (ClaimStatus.APPROVED, ClaimStatus.PAID):
        return go_to(PayClaim, request)
    return graceful_complete("rejected")


class ReviewClaim(Step[ClaimRequest]):
    def execute(self, context: Context, input: ClaimRequest) -> StepDecision:
        state = CLAIM.get(context)
        if input.amount_cents <= AUTO_APPROVAL_LIMIT_CENTS:
            CLAIM.set(
                context,
                replace(
                    state,
                    status=ClaimStatus.APPROVED,
                    decision_source=DecisionSource.AUTOMATIC,
                    decision_comment="Auto-approved: 500 USD or less",
                ),
            )
            return go_to(PayClaim, input)
        # Lock-protected write: an RPC could only reject (status SUBMITTED) before this.
        CLAIM.set(context, replace(state, status=ClaimStatus.PENDING_MANAGER))
        return go_to(AwaitManagerDecision, input)

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(CLAIM.lock(),))


class AwaitManagerDecision(Step[ClaimRequest]):
    def __init__(self, deadline: timedelta) -> None:
        self._deadline = deadline

    def wait_for(self, context: Context, input: ClaimRequest) -> Wait:
        return Wait.any_of(DECISION_RECORDED.for_one(), Timer.by_duration(self._deadline))

    def execute(self, context: Context, input: ClaimRequest) -> StepDecision:
        state = CLAIM.get(context)
        if state.status in _DECIDED:  # a decision won, even if the timer fired too
            return _route_after_decision(state, input)
        # Only the timer can wake us while still undecided: escalate. After this commit
        # the manager's decisions are rejected, so only the finance director counts.
        CLAIM.set(context, replace(state, status=ClaimStatus.PENDING_FINANCE_DIRECTOR))
        return go_to(AwaitFinanceDirectorDecision, input)

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(CLAIM.lock(),))


class AwaitFinanceDirectorDecision(Step[ClaimRequest]):
    """No deadline: waits until the finance director decides."""

    def wait_for(self, context: Context, input: ClaimRequest) -> Wait:
        return Wait.until(DECISION_RECORDED.for_one())

    def execute(self, context: Context, input: ClaimRequest) -> StepDecision:
        return _route_after_decision(CLAIM.get(context), input)


class PayClaim(Step[ClaimRequest]):
    """Reimburse exactly once.

    The payroll reference is derived from the claim number, so every retry (after a
    timeout that already paid, or after hours of downtime) is the same payment.
    """

    def __init__(self, payroll: Callable[[str, str, int], str]) -> None:
        self._payroll = payroll

    def execute(self, context: Context, input: ClaimRequest) -> StepDecision:
        reference = f"expense-claim-{input.claim_number}"
        payment_number = self._payroll(reference, input.employee, input.amount_cents)
        CLAIM.set(
            context,
            replace(CLAIM.get(context), status=ClaimStatus.PAID, payment_number=payment_number),
        )
        return graceful_complete(payment_number)

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=2),
            heartbeat_timeout=timedelta(minutes=2),
            # Payroll may be down for hours: keep retrying (backoff capped at 5 minutes)
            # for up to two weeks. Attempts are unlimited within that budget.
            execute_retry=RetryPolicy(
                initial_interval=timedelta(seconds=5),
                backoff_coefficient=2.0,
                maximum_interval=timedelta(minutes=5),
                maximum_attempts=0,
                total_duration=timedelta(days=14),
            ),
        )


class ExpenseClaimFlow(Flow[ClaimRequest]):
    def __init__(
        self,
        payroll: Callable[[str, str, int], str],
        manager_deadline: timedelta = MANAGER_DEADLINE,
    ) -> None:
        self.review_claim = ReviewClaim()
        self.await_manager_decision = AwaitManagerDecision(manager_deadline)
        self.await_finance_director_decision = AwaitFinanceDirectorDecision()
        self.pay_claim = PayClaim(payroll)

    def get_steps(self) -> StepList[ClaimRequest]:
        return StepList.start_step(self.review_claim).other_steps(
            self.await_manager_decision,
            self.await_finance_director_decision,
            self.pay_claim,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(CLAIM, DECISION_RECORDED)

    @rpc(timeout=timedelta(seconds=10), lock_attributes=(CLAIM.lock(),))
    def submit_decision(self, context: Context, request: DecisionRequest) -> RPCResult[DecisionResult]:
        state = CLAIM.get(context)
        status = state.status

        def rejected(reason: str) -> RPCResult[DecisionResult]:
            return RPCResult(DecisionResult(False, reason, status))

        if request.source is DecisionSource.MANAGER:
            if status is ClaimStatus.PENDING_FINANCE_DIRECTOR:
                return rejected("Not accepted: the claim moved to the finance director")
            if status is ClaimStatus.PENDING_MANAGER and request.decided_by != state.manager:
                return rejected("Not accepted: only the employee's manager may decide as manager")
            expected = ClaimStatus.PENDING_MANAGER
        elif request.source is DecisionSource.FINANCE_DIRECTOR:
            if status is ClaimStatus.PENDING_MANAGER:
                return rejected("Not accepted: the finance director cannot decide before the escalation")
            expected = ClaimStatus.PENDING_FINANCE_DIRECTOR
        else:
            return rejected("Not accepted: decision source must be manager or finance_director")
        if status is not expected:
            if status in _DECIDED:
                return rejected("Not accepted: the claim was already decided")
            return rejected("Not accepted: the claim is not awaiting a decision")

        decided = replace(
            state,
            status=ClaimStatus.APPROVED if request.approve else ClaimStatus.REJECTED,
            decision_source=request.source,
            decided_by=request.decided_by,
            decision_comment=request.comment,
        )
        CLAIM.set(context, decided)
        DECISION_RECORDED.publish(context, request.source.value)
        return RPCResult(DecisionResult(True, "Accepted", decided.status))
