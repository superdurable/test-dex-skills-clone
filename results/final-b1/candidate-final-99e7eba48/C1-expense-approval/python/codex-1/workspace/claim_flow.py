from dataclasses import dataclass, replace
from datetime import timedelta
import asyncio

from dex import (AsyncContext, Attribute, Channel, Context, Flow, PersistenceSchema,
                 RPCResult, RetryPolicy, Step, StepDecision, StepList, StepOptions,
                 Timer, Wait, go_to, graceful_complete, rpc)

@dataclass(frozen=True)
class Claim:
    claim_number: str
    employee: str
    manager: str
    finance_director: str
    amount_cents: int
    description: str

@dataclass(frozen=True)
class Decision:
    actor: str
    source: str
    approved: bool
    comment: str = ""

@dataclass(frozen=True)
class ClaimState:
    claim: Claim
    status: str
    decision: Decision | None = None
    payment_number: str = ""

STATE = Attribute("claim-state", ClaimState)
MANAGER_DECIDED = Channel("manager-decided", bool)
DIRECTOR_DECIDED = Channel("director-decided", bool)

# dex:group group-id:review group-label:"Review"
# dex:explanation text:"Record the claim and apply the automatic approval threshold."
class AssessClaim(Step[Claim]):
    def execute(self, context: Context, input: Claim) -> StepDecision:
        if input.amount_cents <= 50000:
            STATE.set(context, ClaimState(input, "approved"))
            return go_to(ReimburseClaim, input)
        STATE.set(context, ClaimState(input, "awaiting_manager"))
        return go_to(AwaitManager, input)

# dex:group group-id:review group-label:"Review"
# dex:explanation text:"Wait three days for the manager or escalate to the finance director."
class AwaitManager(Step[Claim]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE.lock(),))
    def wait_for(self, context: Context, input: Claim) -> Wait:
        return Wait.any_of(MANAGER_DECIDED.for_one(), Timer.by_duration(timedelta(days=3)))
    def execute(self, context: Context, input: Claim) -> StepDecision:
        state = STATE.get(context)
        if state.status in ("approved", "rejected"):
            if state.status == "approved":
                return go_to(ReimburseClaim, input)
            return graceful_complete(state)
        if context.has_timer_fired():
            STATE.set(context, replace(state, status="awaiting_finance_director"))
            return go_to(AwaitDirector, input)
        raise ValueError("decision signal without a decision")

# dex:group group-id:review group-label:"Review"
# dex:explanation text:"Wait without a deadline for the finance director's decision."
class AwaitDirector(Step[Claim]):
    def wait_for(self, context: Context, input: Claim) -> Wait:
        return Wait.until(DIRECTOR_DECIDED.for_one())
    def execute(self, context: Context, input: Claim) -> StepDecision:
        state = STATE.get(context)
        if state.status == "approved":
            return go_to(ReimburseClaim, input)
        return graceful_complete(state)

async def payroll_payment(reference: str, employee: str, amount_cents: int) -> str:
    """Fixed service substitute: a real service must deduplicate by reference."""
    return "PAY-" + reference

# dex:group group-id:payment group-label:"Payment"
# dex:explanation text:"Reimburse using a stable payroll reference and retain the payment number."
class ReimburseClaim(Step[Claim]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(days=7),
                           heartbeat_timeout=timedelta(minutes=2),
                           execute_retry=RetryPolicy(maximum_attempts=0, total_duration=timedelta(days=365)))
    async def execute(self, context: AsyncContext, input: Claim) -> StepDecision:  # type: ignore[override]
        reference = "expense-" + input.claim_number
        while True:
            try:
                number = await asyncio.wait_for(payroll_payment(reference, input.employee, input.amount_cents), 10)
                break
            except (TimeoutError, ConnectionError, OSError):
                await context.heartbeat("payroll unavailable; retrying same reference")
                await asyncio.sleep(30)
        state = STATE.get(context)
        STATE.set(context, replace(state, status="paid", payment_number=number))
        return graceful_complete(number)

class ExpenseClaimFlow(Flow[Claim]):
    def __init__(self) -> None:
        self.assess = AssessClaim()
        self.manager = AwaitManager()
        self.director = AwaitDirector()
        self.reimburse = ReimburseClaim()
    def get_steps(self) -> StepList[Claim]:
        return StepList.start_step(self.assess).other_steps(self.manager, self.director, self.reimburse)
    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATE, MANAGER_DECIDED, DIRECTOR_DECIDED)

    @rpc(lock_attributes=(STATE.lock(),), is_transactional=True)
    def decide_claim(self, context: Context, input: Decision) -> RPCResult[str]:
        state = STATE.get(context)
        if state is None:
            return RPCResult("not ready")
        expected = {"awaiting_manager": ("manager", state.claim.manager),
                    "awaiting_finance_director": ("finance_director", state.claim.finance_director)}.get(state.status)
        if expected is None or (input.source, input.actor) != expected:
            return RPCResult("not accepted")
        if type(input.approved) is not bool or not isinstance(input.comment, str):
            return RPCResult("not accepted")
        STATE.set(context, replace(state, status="approved" if input.approved else "rejected", decision=input))
        if input.source == "manager":
            MANAGER_DECIDED.publish(context, True)
        else:
            DIRECTOR_DECIDED.publish(context, True)
        return RPCResult("accepted")
