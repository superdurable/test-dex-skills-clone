"""A durable expense claim. Money is represented as integer US cents."""
from dataclasses import dataclass, replace
from datetime import datetime, timedelta, timezone
import math

from dex import (Attribute, Context, Flow, PersistenceSchema, RetryPolicy, RPCResult,
                 Step, StepDecision, StepDurability, StepList, StepMovement,
                 StepOptions, Timer, Wait, dead_end, go_to, graceful_complete, rpc)


@dataclass(frozen=True)
class Claim:
    claim_number: str
    employee: str
    manager: str
    amount_cents: int
    description: str


@dataclass(frozen=True)
class ClaimState:
    claim: Claim
    status: str  # awaiting_manager, awaiting_finance_director, approved, rejected, paid
    decision_source: str = ""
    decision_comment: str = ""
    payment_number: str = ""


@dataclass(frozen=True)
class Decision:
    actor: str
    source: str  # manager or finance_director
    approve: bool
    comment: str = ""


@dataclass(frozen=True)
class DecisionResult:
    accepted: bool
    reason: str


STATE = Attribute("claim-state", ClaimState)
DEADLINE = timedelta(days=3)


def payroll_pay(reference: str, employee: str, amount_cents: int, timeout_seconds: int) -> str:
    """Fixed-result stand-in for an idempotent payroll API.

    The real service must use reference as its idempotency key, retain that key
    for the claim lifetime, and return the original payment number on replay.
    """
    return "PAY-" + reference


# dex:group group-id:approval group-label:"Approval"
# dex:explanation text:"Escalate an undecided claim after the manager deadline."
class AwaitManagerDeadline(Step[Claim]):
    def wait_for(self, context: Context, input: Claim) -> Wait:
        seconds = max(0, math.ceil((context.flow_started_at + DEADLINE - datetime.now(timezone.utc)).total_seconds()))
        return Wait.until(Timer.by_duration(timedelta(seconds=seconds)))

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE.lock(),))

    def execute(self, context: Context, input: Claim) -> StepDecision:
        state = STATE.get(context)
        if state.status == "awaiting_manager":
            STATE.set(context, replace(state, status="awaiting_finance_director"))
        return dead_end()


# dex:group group-id:payment group-label:"Reimbursement"
# dex:explanation text:"Pay payroll with a stable idempotency reference and record the receipt."
class ReimburseClaim(Step[Claim]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=30), heartbeat_timeout=timedelta(seconds=30),
            execute_durability=StepDurability.SYNC,
            execute_retry=RetryPolicy(initial_interval=timedelta(seconds=5), maximum_interval=timedelta(minutes=5), total_duration=timedelta(hours=24)),
        ).on_execute_failure_proceed_to(RetryReimbursement)

    def execute(self, context: Context, input: Claim) -> StepDecision:
        payment_number = payroll_pay("expense-" + input.claim_number, input.employee, input.amount_cents, 20)
        state = STATE.get(context)
        STATE.set(context, replace(state, status="paid", payment_number=payment_number))
        return graceful_complete(None)


# dex:group group-id:payment group-label:"Reimbursement"
# dex:explanation text:"Continue payment recovery after a retry window expires."
class RetryReimbursement(Step[Claim]):
    def execute(self, context: Context, input: Claim) -> StepDecision:
        return go_to(ReimburseClaim, input)


# dex:group group-id:approval group-label:"Approval"
# dex:explanation text:"Route the submitted claim to approval or reimbursement."
class SubmitClaim(Step[Claim]):
    def execute(self, context: Context, input: Claim) -> StepDecision:
        if input.amount_cents <= 50000:
            return go_to(ReimburseClaim, input)
        return go_to(AwaitManagerDeadline, input)


# dex:group group-id:approval group-label:"Approval"
# dex:explanation text:"Close a rejected claim."
class CloseRejectedClaim(Step[Claim]):
    def execute(self, context: Context, input: Claim) -> StepDecision:
        return graceful_complete(None)


class ExpenseClaim(Flow[Claim]):
    def __init__(self, finance_director: str):
        self.finance_director = finance_director
        self.submit = SubmitClaim()
        self.deadline = AwaitManagerDeadline()
        self.reimburse = ReimburseClaim()
        self.retry = RetryReimbursement()
        self.close = CloseRejectedClaim()

    def get_steps(self) -> StepList[Claim]:
        return StepList.start_step(self.submit).other_steps(self.deadline, self.reimburse, self.retry, self.close)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATE)

    @rpc(timeout=timedelta(seconds=10), lock_attributes=(STATE.lock(),))
    def decide_claim(self, context: Context, input: Decision) -> RPCResult[DecisionResult]:
        state = STATE.get(context)
        # Enforce the deadline even if the timer's Execute is still queued.
        if state.status == "awaiting_manager" and datetime.now(timezone.utc) >= context.flow_started_at + DEADLINE:
            state = replace(state, status="awaiting_finance_director")
            STATE.set(context, state)
        required = {"awaiting_manager": ("manager", state.claim.manager),
                    "awaiting_finance_director": ("finance_director", self.finance_director)}.get(state.status)
        if required is None or (input.source, input.actor) != required:
            return RPCResult(DecisionResult(False, "Decision not accepted: claim is no longer awaiting this actor."))
        if type(input.approve) is not bool:
            return RPCResult(DecisionResult(False, "Decision not accepted: approve must be a boolean."))
        STATE.set(context, replace(state, status="approved" if input.approve else "rejected",
                                   decision_source=input.source, decision_comment=input.comment))
        target = self.reimburse if input.approve else self.close
        return RPCResult(DecisionResult(True, "Decision accepted."),
                         next_steps=(StepMovement.of(target, state.claim),),
                         canceling_steps=(self.deadline,))
