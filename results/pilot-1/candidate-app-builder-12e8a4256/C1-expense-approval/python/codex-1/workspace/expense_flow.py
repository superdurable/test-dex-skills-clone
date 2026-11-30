from dataclasses import dataclass
from datetime import datetime, timedelta, timezone

from dex import (Attribute, Context, Flow, PersistenceSchema, RPCResult, RetryPolicy,
                 Step, StepDecision, StepList, StepMovement, StepOptions, Timer, Wait,
                 dead_end, go_to, graceful_complete, rpc)


@dataclass(frozen=True)
class Claim:
    claim_number: str
    employee: str
    manager: str
    amount_cents: int
    description: str
    finance_director: str


@dataclass(frozen=True)
class Decision:
    actor: str
    role: str
    approved: bool
    comment: str = ""
    request_id: str = ""
    request_id: str = ""


@dataclass(frozen=True)
class DecisionResult:
    accepted: bool
    message: str


CLAIM = Attribute("claim", Claim)
STATUS = Attribute("status", str)
DECISION = Attribute("decision", Decision)
PAYMENT = Attribute("payment_number", str)


def payroll_payment(reference: str, employee: str, amount_cents: int, timeout_seconds: int) -> str:
    """Fixed-result stand-in for idempotent payroll; repeated reference returns same number."""
    return "PAY-" + reference


# dex:group group-id:review group-label:"Review"
# dex:explanation text:"Wait for the manager deadline and escalate an undecided claim."
class EscalateClaim(Step[Claim]):
    def wait_for(self, context: Context, input: Claim) -> Wait:
        remaining = max(0, (context.flow_started_at + timedelta(days=3) - datetime.now(timezone.utc)).total_seconds())
        return Wait.until(Timer.by_duration(timedelta(seconds=int(remaining + 0.999999))))

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATUS.lock(),))

    def execute(self, context: Context, input: Claim) -> StepDecision:
        if STATUS.get(context) == "pending_manager":
            STATUS.set(context, "pending_director")
        return dead_end()


# dex:group group-id:payment group-label:"Payment"
# dex:explanation text:"Reimburse an approved claim using a stable payroll reference."
class PayClaim(Step[Claim]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(seconds=30),
                           heartbeat_timeout=timedelta(seconds=30),
                           execute_retry=RetryPolicy(initial_interval=timedelta(seconds=5),
                               backoff_coefficient=2, maximum_interval=timedelta(minutes=10),
                               maximum_attempts=0, total_duration=timedelta(days=3650)))

    def execute(self, context: Context, input: Claim) -> StepDecision:
        payment = payroll_payment(input.claim_number, input.employee, input.amount_cents, 20)
        PAYMENT.set(context, payment)
        STATUS.set(context, "paid")
        return graceful_complete(payment)


# dex:group group-id:submit group-label:"Submit"
# dex:explanation text:"Route the claim for review or automatic reimbursement."
class RouteClaim(Step[Claim]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATUS.lock(),))

    def execute(self, context: Context, input: Claim) -> StepDecision:
        if input.amount_cents <= 50000:
            return go_to(PayClaim, input)
        if STATUS.get(context) == "pending_manager":
            return go_to(EscalateClaim, input)
        return dead_end()


class ExpenseClaimFlow(Flow[Claim]):
    def __init__(self) -> None:
        self.route = RouteClaim()
        self.escalate = EscalateClaim()
        self.pay = PayClaim()

    def get_steps(self) -> StepList[Claim]:
        return StepList.start_step(self.route).other_steps(self.escalate, self.pay)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(CLAIM, STATUS, DECISION, PAYMENT)

    @rpc(timeout=timedelta(seconds=10), lock_attributes=(STATUS.lock(),))
    def decide_claim(self, context: Context, input: Decision) -> RPCResult[DecisionResult]:
        claim = CLAIM.get(context)
        status = STATUS.get(context)
        if claim is None:
            return RPCResult(DecisionResult(False, "Claim is unavailable"))
        expired = datetime.now(timezone.utc) >= context.flow_started_at + timedelta(days=3)
        if status == "pending_manager" and expired:
            status = "pending_director"
            STATUS.set(context, status)
        allowed = ((status == "pending_manager" and input.role == "manager" and input.actor == claim.manager)
                   or (status == "pending_director" and input.role == "finance_director" and input.actor == claim.finance_director))
        if not allowed:
            return RPCResult(DecisionResult(False, "Decision not accepted: claim is no longer awaiting this actor"))
        DECISION.set(context, input)
        STATUS.set(context, "approved" if input.approved else "rejected")
        if input.approved:
            return RPCResult(DecisionResult(True, "Decision accepted"),
                             next_steps=(StepMovement.of(PayClaim, claim),),
                             canceling_steps=(EscalateClaim,))
        return RPCResult(DecisionResult(True, "Decision accepted"), canceling_steps=(EscalateClaim,))
