"""ExpenseClaimFlow: one durable run per expense claim."""
import asyncio
from datetime import timedelta

from dex import (
    AsyncContext, Attribute, Channel, Context, Flow, PersistenceSchema, RetryPolicy,
    RPCResult, Step, StepDecision, StepList, StepOptions, Timer, Wait, go_to,
    graceful_complete, rpc,
)

from .models import (
    ClaimRequest, ClaimState, ClaimStatus, DecisionRequest, DecisionResult, PaymentReceipt,
    Role, AUTO_APPROVAL_LIMIT_CENTS,
)
from .services import PayrollService

ESCALATION_AFTER = timedelta(days=3)
FINANCE_DIRECTOR = "finance-director"  # identity allowed to decide as finance director

CLAIM = Attribute("claim", ClaimRequest)
CLAIM_STATE = Attribute("claim-state", ClaimState)
# Wake-up signal only; the decision itself lives in CLAIM_STATE.
DECISION_MADE = Channel("decision-made", str)


def payroll_reference(claim_number: str) -> str:
    """Caller-chosen payroll reference: one claim, one payment, across all retries."""
    return f"expense-claim-{claim_number}"


class RouteClaim(Step[ClaimRequest]):
    def execute(self, context: Context, input: ClaimRequest) -> StepDecision:
        if input.amount_cents <= AUTO_APPROVAL_LIMIT_CENTS:
            return go_to(PayClaim, input)  # state was started as approved/automatic
        return go_to(AwaitManagerDecision, input)


class _AwaitDecision(Step[ClaimRequest]):
    """Shared by both deciders. Reads the committed state under the state lock,
    so it cannot interleave with a decision RPC."""

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(CLAIM_STATE.lock(),))

    def _after_decision(self, state: ClaimState, input: ClaimRequest) -> StepDecision:
        if state.status == ClaimStatus.APPROVED.value:
            return go_to(PayClaim, input)
        return graceful_complete(state.status)  # rejected


class AwaitManagerDecision(_AwaitDecision):
    def __init__(self, escalation_after: timedelta) -> None:
        self._escalation_after = escalation_after

    def wait_for(self, context: Context, input: ClaimRequest) -> Wait:
        return Wait.any_of(DECISION_MADE.for_one(), Timer.by_duration(self._escalation_after))

    def execute(self, context: Context, input: ClaimRequest) -> StepDecision:
        state = CLAIM_STATE.get(context)
        if state.status != ClaimStatus.AWAITING_MANAGER.value:
            return self._after_decision(state, input)  # manager decided before the deadline
        if context.has_timer_fired():
            CLAIM_STATE.set(context, ClaimState(
                ClaimStatus.AWAITING_FINANCE_DIRECTOR.value, Role.FINANCE_DIRECTOR.value))
            return go_to(AwaitFinanceDirectorDecision, input)
        return go_to(AwaitManagerDecision, input)  # defensive: nothing decided yet


class AwaitFinanceDirectorDecision(_AwaitDecision):
    def wait_for(self, context: Context, input: ClaimRequest) -> Wait:
        return Wait.until(DECISION_MADE.for_one())  # no deadline

    def execute(self, context: Context, input: ClaimRequest) -> StepDecision:
        state = CLAIM_STATE.get(context)
        if state.status == ClaimStatus.AWAITING_FINANCE_DIRECTOR.value:
            return go_to(AwaitFinanceDirectorDecision, input)  # defensive
        return self._after_decision(state, input)


class PayClaim(Step[ClaimRequest]):
    """Reimburse through payroll. Safe to repeat: the reference is fixed per claim,
    so a retry after a timeout that already paid is the same payment."""

    def __init__(self, payroll: PayrollService) -> None:
        self._payroll = payroll

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=60),
            # Payroll can be down for hours: retry (capped at 5 min apart) for 30 days.
            execute_retry=RetryPolicy(
                initial_interval=timedelta(seconds=5),
                backoff_coefficient=2.0,
                maximum_interval=timedelta(minutes=5),
                total_duration=timedelta(days=30),
            ),
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: ClaimRequest
    ) -> StepDecision:
        state = CLAIM_STATE.get(context)
        if state.status == ClaimStatus.PAID.value:
            return graceful_complete(PaymentReceipt(state.payment_number))
        payment_number = await asyncio.to_thread(
            self._payroll, payroll_reference(input.claim_number), input.employee,
            input.amount_cents)
        CLAIM_STATE.set(context, ClaimState(
            ClaimStatus.PAID.value, "", state.decided_by, state.comment, payment_number))
        return graceful_complete(PaymentReceipt(payment_number))


class ExpenseClaimFlow(Flow[ClaimRequest]):
    def __init__(self, payroll: PayrollService, escalation_after: timedelta = ESCALATION_AFTER) -> None:
        self.route_claim = RouteClaim()
        self.await_manager = AwaitManagerDecision(escalation_after)
        self.await_finance_director = AwaitFinanceDirectorDecision()
        self.pay_claim = PayClaim(payroll)

    def get_steps(self) -> StepList[ClaimRequest]:
        return StepList.start_step(self.route_claim).other_steps(
            self.await_manager, self.await_finance_director, self.pay_claim)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(CLAIM, CLAIM_STATE, DECISION_MADE)

    @rpc(timeout=timedelta(seconds=10), lock_attributes=(CLAIM_STATE.lock(),), is_transactional=True)
    def decide_claim(self, context: Context, request: DecisionRequest) -> RPCResult[DecisionResult]:
        """Accept at most one decision; later or unauthorized ones are refused."""
        state = CLAIM_STATE.get(context)
        claim = CLAIM.get(context)

        def refuse(reason: str) -> RPCResult[DecisionResult]:
            return RPCResult(DecisionResult(False, reason, state))

        if state.pending_decider == "":
            return refuse("claim is no longer awaiting a decision")
        if request.role != state.pending_decider:
            return refuse(f"claim is awaiting the {state.pending_decider}, not the {request.role}")
        expected_actor = claim.manager if request.role == Role.MANAGER.value else FINANCE_DIRECTOR
        if request.actor != expected_actor:
            return refuse(f"{request.actor} is not allowed to decide as {request.role}")
        decided = ClaimState(
            ClaimStatus.APPROVED.value if request.approve else ClaimStatus.REJECTED.value,
            "", request.role, request.comment)
        CLAIM_STATE.set(context, decided)
        DECISION_MADE.publish(context, request.role)
        return RPCResult(DecisionResult(True, "accepted", decided))
