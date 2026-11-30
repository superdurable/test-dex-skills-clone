"""One durable Dex run per expense claim."""
import asyncio
from dataclasses import dataclass, replace
from datetime import timedelta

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
MANAGER_DECISION = Channel("manager-decision", bool)
DIRECTOR_DECISION = Channel("director-decision", bool)
LOCK = (STATE.lock(),)


def payroll_pay(reference: str, employee: str, amount_cents: int) -> str:
    """Fixed stand-in. A real service must deduplicate durably by reference."""
    return "PAY-" + reference


# dex:group group-id:submission group-label:"Submission"
# dex:explanation text:"Record the claim and apply the automatic approval threshold."
class SubmitClaim(Step[Claim]):
    def execute(self, context: Context, input: Claim) -> StepDecision:
        if input.amount_cents <= 50000:
            STATE.set(context, ClaimState(input, "approved", "automatic"))
            return go_to(ReimburseClaim, input)
        STATE.set(context, ClaimState(input, "awaiting_manager"))
        return go_to(AwaitManager, input)


# dex:group group-id:approval group-label:"Approval"
# dex:explanation text:"Wait three days for a manager decision before escalating."
class AwaitManager(Step[Claim]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=LOCK)

    def wait_for(self, context: Context, input: Claim) -> Wait:
        return Wait.any_of(MANAGER_DECISION.for_one(), Timer.by_duration(timedelta(days=3), condition_id="manager-deadline"))

    def execute(self, context: Context, input: Claim) -> StepDecision:
        state = STATE.get(context)
        if state.status == "awaiting_manager" and context.has_timer_fired():
            STATE.set(context, replace(state, status="awaiting_finance_director"))
            return go_to(AwaitDirector, input)
        if state.status == "approved":
            return go_to(ReimburseClaim, input)
        return graceful_complete(state.status)


# dex:group group-id:approval group-label:"Approval"
# dex:explanation text:"Wait without a deadline for the finance director decision."
class AwaitDirector(Step[Claim]):
    def wait_for(self, context: Context, input: Claim) -> Wait:
        return Wait.until(DIRECTOR_DECISION.for_one())

    def execute(self, context: Context, input: Claim) -> StepDecision:
        state = STATE.get(context)
        if state.status == "approved":
            return go_to(ReimburseClaim, input)
        return graceful_complete(state.status)


# dex:group group-id:payment group-label:"Payment"
# dex:explanation text:"Retry the idempotent payroll request until a payment number is obtained."
class ReimburseClaim(Step[Claim]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(days=7),
                           heartbeat_timeout=timedelta(minutes=1),
                           execute_retry=RetryPolicy(maximum_attempts=0))

    async def execute(self, context: AsyncContext, input: Claim) -> StepDecision:  # type: ignore[override]
        reference = "expense-" + input.claim_number
        while True:
            try:
                number = await asyncio.wait_for(
                    asyncio.to_thread(payroll_pay, reference, input.employee, input.amount_cents),
                    timeout=10)
                break
            except (TimeoutError, ConnectionError, OSError):
                await context.heartbeat("waiting for payroll")
                await asyncio.sleep(20)
        state = STATE.get(context)
        STATE.set(context, replace(state, status="paid", payment_number=number))
        return graceful_complete(number)


class ExpenseClaimFlow(Flow[Claim]):
    def __init__(self) -> None:
        self.submit = SubmitClaim()
        self.manager = AwaitManager()
        self.director = AwaitDirector()
        self.pay = ReimburseClaim()

    def get_steps(self) -> StepList[Claim]:
        return StepList.start_step(self.submit).other_steps(self.manager, self.director, self.pay)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATE, MANAGER_DECISION, DIRECTOR_DECISION)

    @rpc(lock_attributes=LOCK)
    def decide_claim(self, context: Context, input: Decision) -> RPCResult[DecisionResult]:
        state = STATE.get(context)
        if state is None:
            return RPCResult(DecisionResult(False, "Claim is still starting"))
        if input.source == "manager":
            expected_status, actor, channel = "awaiting_manager", state.claim.manager, MANAGER_DECISION
        elif input.source == "finance_director":
            expected_status, actor, channel = "awaiting_finance_director", state.claim.finance_director, DIRECTOR_DECISION
        else:
            return RPCResult(DecisionResult(False, "Unknown decision source"))
        if state.status != expected_status or input.actor != actor:
            return RPCResult(DecisionResult(False, "Decision not accepted: wrong actor or claim no longer awaiting this decision"))
        STATE.set(context, replace(state, status="approved" if input.approve else "rejected",
                                   decision_source=input.source, comment=input.comment))
        channel.publish(context, input.approve)
        return RPCResult(DecisionResult(True, "Decision accepted"))
