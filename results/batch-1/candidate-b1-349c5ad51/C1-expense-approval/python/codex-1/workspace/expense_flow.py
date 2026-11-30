"""One durable expense claim per Flow. Amounts are integer US cents."""
import asyncio
from dataclasses import dataclass, replace
from datetime import timedelta

from dex import (AsyncContext, Attribute, Channel, Context, Flow, PersistenceSchema,
                 RPCResult, Step, StepDecision, StepList, StepOptions, Timer, Wait,
                 go_to, graceful_complete, rpc)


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
    status: str
    decision_source: str = ""
    comment: str = ""
    payment_number: str = ""


@dataclass(frozen=True)
class Decision:
    actor: str
    source: str
    approved: bool
    comment: str = ""


@dataclass(frozen=True)
class DecisionResult:
    accepted: bool
    reason: str


def finance_director() -> str:
    """Stub for the organization's directory service."""
    return "finance-director"


async def payroll_pay(reference: str, employee: str, amount_cents: int) -> str:
    """Stub for an idempotent payroll service; same reference yields same payment."""
    return "PAY-" + reference


STATE = Attribute("claim-state", ClaimState)
DECIDED = Channel("decision-recorded", bool)


# dex:group group-id:submission group-label:"Submission"
# dex:explanation text:"Initialize the claim and apply the automatic approval threshold."
class InitializeClaim(Step[Claim]):
    def execute(self, context: Context, input: Claim) -> StepDecision:
        if input.amount_cents <= 50000:
            STATE.set(context, ClaimState(input, "approved", "automatic"))
            return go_to(ReimburseClaim, input)
        STATE.set(context, ClaimState(input, "awaiting_manager"))
        return go_to(AwaitManager, input)


# dex:group group-id:approval group-label:"Approval"
# dex:explanation text:"Wait three days for the manager or escalate to the finance director."
class AwaitManager(Step[Claim]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE.lock(),))

    def wait_for(self, context: Context, input: Claim) -> Wait:
        return Wait.any_of(DECIDED.for_one(), Timer.by_duration(timedelta(days=3)))

    def execute(self, context: Context, input: Claim) -> StepDecision:
        state = STATE.get(context)
        if state.status == "approved":
            return go_to(ReimburseClaim, input)
        if state.status == "rejected":
            return graceful_complete("rejected")
        if context.has_timer_fired():
            STATE.set(context, replace(state, status="awaiting_finance_director"))
            return go_to(AwaitDirector, input)
        raise ValueError("decision wake without a decision")


# dex:group group-id:approval group-label:"Approval"
# dex:explanation text:"Wait without a deadline for the finance director's decision."
class AwaitDirector(Step[Claim]):
    def wait_for(self, context: Context, input: Claim) -> Wait:
        return Wait.until(DECIDED.for_one())

    def execute(self, context: Context, input: Claim) -> StepDecision:
        state = STATE.get(context)
        if state.status == "approved":
            return go_to(ReimburseClaim, input)
        return graceful_complete("rejected")


# dex:group group-id:payment group-label:"Payment"
# dex:explanation text:"Pay with a stable reference until payroll confirms the payment."
class ReimburseClaim(Step[Claim]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(days=1),
                           heartbeat_timeout=timedelta(minutes=2))

    async def execute(self, context: AsyncContext, input: Claim) -> StepDecision:  # type: ignore[override]
        reference = context.flow_id
        while True:
            try:
                payment = await asyncio.wait_for(payroll_pay(reference, input.employee, input.amount_cents), timeout=30)
                if not payment:
                    raise ValueError("payroll returned an empty payment number")
                break
            except (TimeoutError, ConnectionError):
                await context.heartbeat(None)
                await asyncio.sleep(30)
        state = STATE.get(context)
        STATE.set(context, replace(state, status="paid", payment_number=payment))
        return graceful_complete(payment)


class ExpenseClaim(Flow[Claim]):
    def __init__(self) -> None:
        self.initialize = InitializeClaim()
        self.await_manager = AwaitManager()
        self.await_director = AwaitDirector()
        self.reimburse = ReimburseClaim()

    def get_steps(self) -> StepList[Claim]:
        return StepList.start_step(self.initialize).other_steps(self.await_manager, self.await_director, self.reimburse)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATE, DECIDED)

    @rpc(lock_attributes=(STATE.lock(),), is_transactional=True)
    def decide_claim(self, context: Context, input: Decision) -> RPCResult[DecisionResult]:
        state = STATE.get(context)
        if state is None:
            return RPCResult(DecisionResult(False, "claim is initializing"))
        expected = {"awaiting_manager": ("manager", state.claim.manager),
                    "awaiting_finance_director": ("finance_director", finance_director())}.get(state.status)
        if expected is None:
            return RPCResult(DecisionResult(False, "claim is no longer awaiting a decision"))
        if (input.source, input.actor) != expected:
            return RPCResult(DecisionResult(False, "actor is not the current decision maker"))
        if type(input.approved) is not bool:
            return RPCResult(DecisionResult(False, "approved must be a boolean"))
        STATE.set(context, replace(state, status="approved" if input.approved else "rejected",
                                   decision_source=input.source, comment=input.comment))
        DECIDED.publish(context, input.approved)
        return RPCResult(DecisionResult(True, "decision accepted"))
