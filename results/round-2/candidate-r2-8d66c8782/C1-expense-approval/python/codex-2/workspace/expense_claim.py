"""Durable expense claim lifecycle. Amounts are integer US cents."""
import asyncio
from dataclasses import dataclass, replace
from datetime import timedelta

from dex import (AsyncContext, Attribute, Channel, Context, Flow, PersistenceSchema,
                 RetryPolicy, RPCResult, Step, StepDecision, StepList, StepOptions,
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
    request_id: str
    actor: str
    role: str
    approved: bool
    comment: str = ""


@dataclass(frozen=True)
class ClaimState:
    claim: Claim
    status: str
    decision: Decision | None = None
    payment_number: str = ""

STATE = Attribute("claim-state", ClaimState)
REVISION = Attribute("revision", int)
MANAGER_DECISIONS = Channel("manager-decisions", Decision)
DIRECTOR_DECISIONS = Channel("director-decisions", Decision)


def save(context: Context, state: ClaimState) -> None:
    STATE.set(context, state)
    REVISION.set(context, (REVISION.get(context) or 0) + 1)


def record_decision(context: Context, decision: Decision) -> Claim:
    state = STATE.get(context)
    assert state is not None
    save(context, replace(state, status="approved" if decision.approved else "rejected", decision=decision))
    return state.claim


# dex:group group-id:claim group-label:"Claim"
# dex:explanation text:"Validate and route a new claim."
class RegisterClaim(Step[Claim]):
    def execute(self, context: Context, input: Claim) -> StepDecision:
        if (not input.claim_number or not input.employee or not input.manager or
                not input.finance_director or not input.description or input.amount_cents <= 0):
            raise ValueError("claim fields must be nonempty and amount must be positive")
        if input.amount_cents <= 50000:
            save(context, ClaimState(input, "approved"))
            return go_to(ReimburseClaim, input)
        save(context, ClaimState(input, "awaiting_manager"))
        return go_to(AwaitManager, input)


# dex:group group-id:decision group-label:"Decision"
# dex:explanation text:"Wait three days for a manager decision, then escalate."
class AwaitManager(Step[Claim]):
    def wait_for(self, context: Context, input: Claim) -> Wait:
        return Wait.any_of(Timer.by_duration(timedelta(days=3)), MANAGER_DECISIONS.for_one())

    def execute(self, context: Context, input: Claim) -> StepDecision:
        if context.has_timer_fired():
            state = STATE.get(context)
            assert state is not None
            save(context, replace(state, status="awaiting_finance_director"))
            return go_to(AwaitDirector, input)
        decision = MANAGER_DECISIONS.results(context)[0]
        claim = record_decision(context, decision)
        if decision.approved:
            return go_to(ReimburseClaim, claim)
        return graceful_complete(None)


# dex:group group-id:decision group-label:"Decision"
# dex:explanation text:"Wait without a deadline for the finance director."
class AwaitDirector(Step[Claim]):
    def wait_for(self, context: Context, input: Claim) -> Wait:
        return Wait.until(DIRECTOR_DECISIONS.for_one())

    def execute(self, context: Context, input: Claim) -> StepDecision:
        decision = DIRECTOR_DECISIONS.results(context)[0]
        claim = record_decision(context, decision)
        if decision.approved:
            return go_to(ReimburseClaim, claim)
        return graceful_complete(None)


async def payroll_payment(reference: str, employee: str, amount_cents: int) -> str:
    """Fixed test double. A real payroll adapter must honor reference idempotency."""
    return "PAY-" + reference


# dex:group group-id:payment group-label:"Payment"
# dex:explanation text:"Retry idempotent payroll until its payment number is known."
class ReimburseClaim(Step[Claim]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(days=1),
                           heartbeat_timeout=timedelta(minutes=2),
                           execute_retry=RetryPolicy(initial_interval=timedelta(seconds=5),
                                                     maximum_interval=timedelta(minutes=1),
                                                     total_duration=timedelta(days=3650)))

    async def execute(self, context: AsyncContext, input: Claim) -> StepDecision:  # type: ignore[override]
        # Flow IDs cannot be reused; this reference survives every attempt and restart.
        reference = context.flow_id
        while True:
            try:
                payment = await asyncio.wait_for(payroll_payment(reference, input.employee, input.amount_cents), 10)
                if not payment:
                    raise ValueError("payroll returned an empty payment number")
                state = STATE.get(context)
                assert state is not None
                save(context, replace(state, status="paid", payment_number=payment))
                return graceful_complete(None)
            except (TimeoutError, ConnectionError):
                await context.heartbeat(None)
                await asyncio.sleep(30)


class ExpenseClaimFlow(Flow[Claim]):
    def __init__(self) -> None:
        self.register = RegisterClaim()
        self.manager = AwaitManager()
        self.director = AwaitDirector()
        self.reimburse = ReimburseClaim()

    def get_steps(self) -> StepList[Claim]:
        return StepList.start_step(self.register).other_steps(self.manager, self.director, self.reimburse)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATE, REVISION, MANAGER_DECISIONS, DIRECTOR_DECISIONS)

    @rpc
    def submit_decision(self, context: Context, input: Decision) -> RPCResult[bool]:
        state = STATE.get(context)
        if state is None or not input.request_id or type(input.approved) is not bool:
            return RPCResult(False)
        if input.role == "manager" and input.actor == state.claim.manager and state.status == "awaiting_manager":
            MANAGER_DECISIONS.publish(context, input)
            return RPCResult(True)
        if input.role == "finance_director" and input.actor == state.claim.finance_director and state.status == "awaiting_finance_director":
            DIRECTOR_DECISIONS.publish(context, input)
            return RPCResult(True)
        return RPCResult(False)
