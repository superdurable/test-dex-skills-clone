from dataclasses import dataclass, replace
from datetime import datetime, timedelta, timezone
import math

from dex import (Attribute, Channel, Context, Flow, PersistenceSchema, RetryPolicy,
                 RPCResult, Step, StepDecision, StepDurability, StepList, StepMovement,
                 StepOptions, Timer, Wait, dead_end, go_to, graceful_complete, rpc)


@dataclass(frozen=True)
class Claim:
    claim_number: str
    employee: str
    manager: str
    finance_director: str
    amount_cents: int
    description: str
    deadline: str


@dataclass(frozen=True)
class ClaimState:
    claim: Claim
    status: str
    decision_source: str = ""
    comment: str = ""
    payment_number: str = ""



@dataclass(frozen=True)
class Decision:
    actor: str
    source: str
    approve: bool
    comment: str = ""


@dataclass(frozen=True)
class DecisionResult:
    accepted: bool
    reason: str


STATE = Attribute("claim-state", ClaimState)
DIRECTOR_WAIT = Channel("director-wait", bool)


def effective_state(state: ClaimState) -> ClaimState:
    if state.status == "manager" and datetime.now(timezone.utc) >= datetime.fromisoformat(state.claim.deadline):
        return replace(state, status="finance_director")
    return state


def payroll_payment(reference: str, amount_cents: int) -> str:
    """Fixed payroll stand-in. A real adapter must enforce the same reference idempotently."""
    return "PAY-" + reference


# dex:group group-id:claim group-label:"Claim"
# dex:explanation text:"Route automatic approvals to payroll and other claims to the manager."
class StartClaim(Step[None]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE.lock(),))

    def execute(self, context: Context, input: None) -> StepDecision:
        state = STATE.get(context)
        if state.status == "approved" and state.decision_source == "automatic":
            return go_to(PayClaim, None)
        if state.status == "manager":
            return go_to(EscalateClaim, None)
        return dead_end()


# dex:group group-id:approval group-label:"Approval"
# dex:explanation text:"Escalate a claim after the manager deadline."
class EscalateClaim(Step[None]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE.lock(),))

    def wait_for(self, context: Context, input: None) -> Wait:
        state = STATE.get(context)
        seconds = max(0, math.ceil((datetime.fromisoformat(state.claim.deadline) - datetime.now(timezone.utc)).total_seconds()))
        return Wait.until(Timer.by_duration(timedelta(seconds=seconds)))

    def execute(self, context: Context, input: None) -> StepDecision:
        state = STATE.get(context)
        if state.status == "manager":
            STATE.set(context, replace(state, status="finance_director"))
        return go_to(AwaitDirector, None)


# dex:group group-id:approval group-label:"Approval"
# dex:explanation text:"Keep the claim open for the finance director without a deadline."
class AwaitDirector(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(DIRECTOR_WAIT.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        return graceful_complete(None)


# dex:group group-id:payment group-label:"Reimbursement"
# dex:explanation text:"Pay with a stable idempotency reference and record the payroll number."
class PayClaim(Step[None]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(seconds=30),
                           execute_durability=StepDurability.SYNC,
                           execute_retry=RetryPolicy(initial_interval=timedelta(seconds=5), maximum_interval=timedelta(minutes=5), total_duration=timedelta(hours=1))).on_execute_failure_proceed_to(RetryPayment)

    def execute(self, context: Context, input: None) -> StepDecision:
        state = STATE.get(context)
        number = payroll_payment("expense-" + state.claim.claim_number, state.claim.amount_cents)
        STATE.set(context, replace(state, status="paid", payment_number=number))
        return graceful_complete(None)


# dex:group group-id:payment group-label:"Reimbursement"
# dex:explanation text:"Renew the payment retry window after a prolonged payroll outage."
class RetryPayment(Step[None]):
    def execute(self, context: Context, input: None) -> StepDecision:
        return go_to(PayClaim, None)


# dex:group group-id:claim group-label:"Claim"
# dex:explanation text:"Close a rejected claim."
class FinishRejected(Step[None]):
    def execute(self, context: Context, input: None) -> StepDecision:
        return graceful_complete(None)


class ExpenseClaim(Flow[None]):
    def __init__(self) -> None:
        self.start = StartClaim()
        self.escalate = EscalateClaim()
        self.await_director = AwaitDirector()
        self.pay = PayClaim()
        self.retry_payment = RetryPayment()
        self.finish = FinishRejected()

    def get_steps(self) -> StepList[None]:
        return StepList.start_step(self.start).other_steps(self.escalate, self.await_director, self.pay, self.retry_payment, self.finish)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATE, DIRECTOR_WAIT)

    @rpc(lock_attributes=(STATE.lock(),), timeout=timedelta(seconds=10))
    def decide_claim(self, context: Context, input: Decision) -> RPCResult[DecisionResult]:
        state = effective_state(STATE.get(context))
        if state.status not in ("manager", "finance_director"):
            return RPCResult(DecisionResult(False, "Claim already decided"))
        expected_actor = state.claim.manager if state.status == "manager" else state.claim.finance_director
        if input.source != state.status or input.actor != expected_actor:
            return RPCResult(DecisionResult(False, "This actor is not the current decision maker"))
        updated = replace(state, status="approved" if input.approve else "rejected", decision_source=input.source, comment=input.comment)
        STATE.set(context, updated)
        target = PayClaim if input.approve else FinishRejected
        return RPCResult(DecisionResult(True, "Decision accepted"), next_steps=(StepMovement.of(target, None),)).with_canceling_steps(EscalateClaim, AwaitDirector)
