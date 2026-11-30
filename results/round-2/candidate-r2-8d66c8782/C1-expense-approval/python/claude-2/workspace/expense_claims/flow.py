"""Expense claim approval and reimbursement as one durable Dex Flow per claim."""

from dataclasses import dataclass, field, replace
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
    force_fail,
    rpc,
)

from .payroll import PayrollService

AUTO_APPROVAL_LIMIT_CENTS = 500_00
MANAGER_DEADLINE = timedelta(days=3)
PAYROLL_CALL_TIMEOUT = timedelta(seconds=30)

# Claim status values, as shown to employees, managers and the finance director.
AWAITING_MANAGER = "awaiting_manager"
AWAITING_FINANCE_DIRECTOR = "awaiting_finance_director"
APPROVED = "approved"
REJECTED = "rejected"
PAID = "paid"

# Who decided.
MANAGER = "manager"
FINANCE_DIRECTOR = "finance_director"
AUTOMATIC = "automatic"


@dataclass(frozen=True)
class ClaimRequest:
    claim_number: str
    employee: str
    manager: str
    amount_cents: int
    description: str


@dataclass(frozen=True)
class Decision:
    role: str  # manager, finance_director or automatic
    decided_by: str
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
    awaiting_role: str = ""  # who has to decide now; empty when nobody
    awaiting_person: str = ""
    decisions: list[Decision] = field(default_factory=list)
    payment_number: str = ""
    payroll_attention: bool = False  # payroll kept failing; waiting for a retry request


@dataclass(frozen=True)
class DecisionInput:
    decided_by: str
    approve: bool
    comment: str = ""


@dataclass(frozen=True)
class DecisionResult:
    accepted: bool
    reason: str  # why a decision was not accepted; empty when accepted
    status: str  # claim status after the call


CLAIM = Attribute("claim", ClaimState)
MANAGER_DECISIONS = Channel("manager-decisions", Decision)
FINANCE_DIRECTOR_DECISIONS = Channel("finance-director-decisions", Decision)
PAYROLL_RETRIES = Channel("payroll-retries", bool)


def _read(context: Context) -> ClaimState:
    state = CLAIM.get(context)
    if state is None:
        raise RuntimeError("claim state has not been initialized")
    return state


# dex:group group-id:intake group-label:"Intake"
# dex:explanation text:"Record the claim and approve it automatically or route it to the manager."
class EvaluateClaim(Step[ClaimRequest]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(CLAIM.lock(),))

    def execute(self, context: Context, input: ClaimRequest) -> StepDecision:
        if input.amount_cents <= 0:
            return force_fail("claim amount must be positive")
        base = ClaimState(
            claim_number=input.claim_number,
            employee=input.employee,
            manager=input.manager,
            amount_cents=input.amount_cents,
            description=input.description,
            status=AWAITING_MANAGER,
        )
        if input.amount_cents <= AUTO_APPROVAL_LIMIT_CENTS:
            CLAIM.set(
                context,
                replace(
                    base,
                    status=APPROVED,
                    decisions=[Decision(AUTOMATIC, "system", True, "within automatic limit")],
                ),
            )
            return go_to(ReimburseClaim, input.claim_number)
        CLAIM.set(context, replace(base, awaiting_role=MANAGER, awaiting_person=input.manager))
        return go_to(AwaitManagerDecision, input.claim_number)


# dex:group group-id:decision group-label:"Approval"
# dex:explanation text:"Wait up to three days for the manager, then escalate to the finance director."
class AwaitManagerDecision(Step[str]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(CLAIM.lock(),))

    def wait_for(self, context: Context, input: str) -> Wait:
        # Channel first: a decision is preferred when both are ready. Timer is the only Timer: skip it by timer index 0.
        return Wait.any_of(MANAGER_DECISIONS.for_one(), Timer.by_duration(MANAGER_DEADLINE))

    def execute(self, context: Context, input: str) -> StepDecision:
        state = _read(context)
        # The RPC accepts a decision only while the claim awaits the manager, and it does so
        # under the same lock, so a stored decision here is the one decision that counts.
        if state.status == APPROVED:
            return go_to(ReimburseClaim, input)
        if state.status == REJECTED:
            return graceful_complete(REJECTED)
        if context.has_timer_fired():
            CLAIM.set(
                context,
                replace(
                    state,
                    status=AWAITING_FINANCE_DIRECTOR,
                    awaiting_role=FINANCE_DIRECTOR,
                    awaiting_person="finance director",
                ),
            )
            return go_to(AwaitFinanceDirectorDecision, input)
        return go_to(AwaitManagerDecision, input)


# dex:group group-id:decision group-label:"Approval"
# dex:explanation text:"Wait without a deadline for the finance director's decision."
class AwaitFinanceDirectorDecision(Step[str]):
    def wait_for(self, context: Context, input: str) -> Wait:
        return Wait.until(FINANCE_DIRECTOR_DECISIONS.for_one())

    def execute(self, context: Context, input: str) -> StepDecision:
        state = _read(context)
        if state.status == APPROVED:
            return go_to(ReimburseClaim, input)
        return graceful_complete(REJECTED)


# dex:group group-id:payment group-label:"Reimbursement"
# dex:explanation text:"Mark a payroll outage so a person can ask for another attempt."
class RecordPayrollFailure(Step[str]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(CLAIM.lock(),))

    def execute(self, context: Context, input: str) -> StepDecision:
        CLAIM.set(context, replace(_read(context), payroll_attention=True))
        return go_to(AwaitPayrollRetry, input)


# dex:group group-id:payment group-label:"Reimbursement"
# dex:explanation text:"Wait for a person to request another payroll attempt."
class AwaitPayrollRetry(Step[str]):
    def wait_for(self, context: Context, input: str) -> Wait:
        return Wait.until(PAYROLL_RETRIES.for_one())

    def execute(self, context: Context, input: str) -> StepDecision:
        return go_to(ReimburseClaim, input)


# dex:group group-id:payment group-label:"Reimbursement"
# dex:explanation text:"Pay the approved claim through payroll once, using a reference derived from the claim number."
class ReimburseClaim(Step[str]):
    def __init__(self, payroll: PayrollService) -> None:
        self.payroll = payroll

    def get_step_options(self) -> StepOptions:
        # Payroll may be down for hours: keep retrying with the same reference for a day,
        # then hand over to a person. Every retry is safe because the reference is stable.
        return StepOptions(
            execute_method_timeout=PAYROLL_CALL_TIMEOUT + timedelta(seconds=30),
            execute_retry=RetryPolicy(
                initial_interval=timedelta(seconds=30),
                backoff_coefficient=2.0,
                maximum_interval=timedelta(minutes=30),
                total_duration=timedelta(hours=24),
            ),
            execute_lock_attributes=(CLAIM.lock(),),
        ).on_execute_failure_proceed_to(RecordPayrollFailure)

    def execute(self, context: Context, input: str) -> StepDecision:
        state = _read(context)
        payment_number = self.payroll.reimburse(
            reference=f"expense-claim-{state.claim_number}",
            employee=state.employee,
            amount_cents=state.amount_cents,
            description=state.description,
            timeout=PAYROLL_CALL_TIMEOUT,
        )
        CLAIM.set(
            context,
            replace(
                state,
                status=PAID,
                awaiting_role="",
                awaiting_person="",
                payment_number=payment_number,
                payroll_attention=False,
            ),
        )
        return graceful_complete(payment_number)


class ExpenseClaimFlow(Flow[ClaimRequest]):
    def __init__(self, payroll: PayrollService, finance_director: str) -> None:
        self.finance_director = finance_director
        self.evaluate_claim = EvaluateClaim()
        self.await_manager_decision = AwaitManagerDecision()
        self.await_finance_director_decision = AwaitFinanceDirectorDecision()
        self.reimburse_claim = ReimburseClaim(payroll)
        self.record_payroll_failure = RecordPayrollFailure()
        self.await_payroll_retry = AwaitPayrollRetry()

    def get_steps(self) -> StepList[ClaimRequest]:
        return StepList.start_step(self.evaluate_claim).other_steps(
            self.await_manager_decision,
            self.await_finance_director_decision,
            self.reimburse_claim,
            self.record_payroll_failure,
            self.await_payroll_retry,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            CLAIM, MANAGER_DECISIONS, FINANCE_DIRECTOR_DECISIONS, PAYROLL_RETRIES
        )

    def _decide(
        self,
        context: Context,
        role: str,
        channel: Channel[Decision],
        input: DecisionInput,
    ) -> DecisionResult:
        state = _read(context)
        awaiting = {MANAGER: AWAITING_MANAGER, FINANCE_DIRECTOR: AWAITING_FINANCE_DIRECTOR}[role]
        if state.status != awaiting:
            if state.status in (AWAITING_MANAGER, AWAITING_FINANCE_DIRECTOR):
                reason = f"the claim is now with the {state.awaiting_role.replace('_', ' ')}"
            else:
                reason = f"the claim is already decided ({state.status})"
            return DecisionResult(False, reason, state.status)
        expected = state.manager if role == MANAGER else self.finance_director
        if input.decided_by != expected:
            return DecisionResult(False, f"{input.decided_by} may not decide as {role}", state.status)
        decision = Decision(role, input.decided_by, input.approve, input.comment)
        status = APPROVED if input.approve else REJECTED
        CLAIM.set(
            context,
            replace(
                state,
                status=status,
                awaiting_role="",
                awaiting_person="",
                decisions=[*state.decisions, decision],
            ),
        )
        channel.publish(context, decision)  # wakes the waiting Step
        return DecisionResult(True, "", status)

    @rpc(timeout=timedelta(seconds=10), lock_attributes=(CLAIM.lock(),))
    def decide_claim_as_manager(
        self, context: Context, input: DecisionInput
    ) -> RPCResult[DecisionResult]:
        return RPCResult(self._decide(context, MANAGER, MANAGER_DECISIONS, input))

    @rpc(timeout=timedelta(seconds=10), lock_attributes=(CLAIM.lock(),))
    def decide_claim_as_finance_director(
        self, context: Context, input: DecisionInput
    ) -> RPCResult[DecisionResult]:
        return RPCResult(
            self._decide(context, FINANCE_DIRECTOR, FINANCE_DIRECTOR_DECISIONS, input)
        )

    @rpc(timeout=timedelta(seconds=10), lock_attributes=(CLAIM.lock(),))
    def retry_payroll_payment(self, context: Context) -> RPCResult[bool]:
        """Ask for another payroll attempt; only meaningful after automatic retries gave up."""
        if not _read(context).payroll_attention:
            return RPCResult(False)
        PAYROLL_RETRIES.publish(context, True)
        return RPCResult(True)
