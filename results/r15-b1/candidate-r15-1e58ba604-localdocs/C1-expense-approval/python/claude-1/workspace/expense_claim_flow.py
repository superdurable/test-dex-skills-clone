"""Expense claim reimbursement process, built on Dex.

One Flow per claim; the Flow ID is the claim number.
"""
import asyncio
import json
import os
import urllib.error
import urllib.request
from dataclasses import dataclass, field, replace
from datetime import timedelta

from dex import (
    AsyncContext, Attribute, Channel, Context, Flow, PersistenceSchema, RetryPolicy,
    RPCResult, Step, StepDecision, StepList, StepOptions, Timer, Wait, go_to,
    graceful_complete, rpc,
)

AUTO_APPROVAL_LIMIT_USD = 500.0
ESCALATION_SECONDS = 3 * 24 * 3600

# Statuses visible to everybody.
PENDING_MANAGER = "PENDING_MANAGER"
PENDING_FINANCE_DIRECTOR = "PENDING_FINANCE_DIRECTOR"
APPROVED = "APPROVED"
REJECTED = "REJECTED"
PAID = "PAID"

MANAGER = "manager"
FINANCE_DIRECTOR = "finance_director"
SYSTEM = "system"


@dataclass(frozen=True)
class ClaimRequest:
    claim_number: str
    employee: str
    manager: str
    amount_usd: float
    description: str
    escalation_seconds: int = ESCALATION_SECONDS


@dataclass(frozen=True)
class DecisionRecord:
    decided_by_role: str  # manager | finance_director | system
    decided_by: str
    approved: bool
    comment: str = ""


@dataclass(frozen=True)
class ClaimState:
    claim_number: str
    employee: str
    manager: str
    amount_usd: float
    description: str
    status: str
    awaiting: str = ""  # who has to decide now: manager | finance_director | ""
    decision: DecisionRecord | None = None
    escalated: bool = False
    payment_number: str = ""


@dataclass(frozen=True)
class DecisionRequest:
    role: str  # manager | finance_director
    actor: str
    approved: bool
    comment: str = ""


@dataclass(frozen=True)
class DecisionOutcome:
    accepted: bool
    reason: str
    status: str


CLAIM = Attribute("claim-state", ClaimState)
MANAGER_DECISIONS = Channel("manager-decisions", DecisionRecord)
FINANCE_DECISIONS = Channel("finance-director-decisions", DecisionRecord)


# dex:group group-id:intake group-label:"Intake"
# dex:explanation text:"Record the claim; auto-approve up to 500 USD, otherwise ask the manager."
class SubmitClaim(Step[ClaimRequest]):
    def execute(self, context: Context, input: ClaimRequest) -> StepDecision:
        base = ClaimState(
            claim_number=input.claim_number, employee=input.employee, manager=input.manager,
            amount_usd=input.amount_usd, description=input.description, status=PENDING_MANAGER,
            awaiting=MANAGER,
        )
        if input.amount_usd <= AUTO_APPROVAL_LIMIT_USD:
            CLAIM.set(context, replace(
                base, status=APPROVED, awaiting="",
                decision=DecisionRecord(SYSTEM, SYSTEM, True, "auto-approved (<= 500 USD)")))
            return go_to(PayReimbursement, input.claim_number)
        CLAIM.set(context, base)
        return go_to(AwaitManager, input)


# dex:group group-id:approval group-label:"Approval"
# dex:explanation text:"Wait up to the escalation period for the manager; escalate when no decision arrived."
class AwaitManager(Step[ClaimRequest]):
    def get_step_options(self) -> StepOptions:
        # Same lock as the decide RPC: the escalation and a decision cannot both count.
        return StepOptions(execute_lock_attributes=(CLAIM.lock(),))

    def wait_for(self, context: Context, input: ClaimRequest) -> Wait:
        return Wait.any_of(
            MANAGER_DECISIONS.for_one(),
            Timer.by_duration(timedelta(seconds=input.escalation_seconds)),
        )

    def execute(self, context: Context, input: ClaimRequest) -> StepDecision:
        state = CLAIM.get(context)
        if state.status == APPROVED:  # an accepted manager decision
            return go_to(PayReimbursement, state.claim_number)
        if state.status == REJECTED:
            return graceful_complete(state.status)
        # Still undecided and the timer fired: the finance director takes over.
        CLAIM.set(context, replace(
            state, status=PENDING_FINANCE_DIRECTOR, awaiting=FINANCE_DIRECTOR, escalated=True))
        return go_to(AwaitFinanceDirector, input)


# dex:group group-id:approval group-label:"Approval"
# dex:explanation text:"Wait without deadline for the finance director's decision."
class AwaitFinanceDirector(Step[ClaimRequest]):
    def wait_for(self, context: Context, input: ClaimRequest) -> Wait:
        return Wait.until(FINANCE_DECISIONS.for_one())

    def execute(self, context: Context, input: ClaimRequest) -> StepDecision:
        state = CLAIM.get(context)
        if state.status == APPROVED:
            return go_to(PayReimbursement, state.claim_number)
        return graceful_complete(state.status)


# dex:group group-id:payment group-label:"Payment"
# dex:explanation text:"Reimburse through payroll with the claim number as idempotency reference; retry until paid."
class PayReimbursement(Step[str]):
    def get_step_options(self) -> StepOptions:
        # Payroll may be down for hours: keep retrying (capped backoff) for 30 days.
        return StepOptions(
            execute_method_timeout=timedelta(minutes=2),
            heartbeat_timeout=timedelta(minutes=2),
            execute_retry=RetryPolicy(
                initial_interval=timedelta(seconds=2), backoff_coefficient=2.0,
                maximum_interval=timedelta(minutes=5), total_duration=timedelta(days=30)),
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: str
    ) -> StepDecision:
        state = CLAIM.get(context)
        if state.status == PAID:
            return graceful_complete(state.payment_number)
        payment_number = await asyncio.to_thread(_pay, state)
        CLAIM.set(context, replace(state, status=PAID, awaiting="", payment_number=payment_number))
        return graceful_complete(payment_number)


def _pay(state: ClaimState) -> str:
    """Call payroll. The reference is stable per claim, so any repeat is one payment.

    Any failure (503, 504 after apply, network) raises and Dex retries with the same reference.
    """
    body = json.dumps({
        "reference": f"expense-claim-{state.claim_number}",
        "claim_number": state.claim_number,
        "employee": state.employee,
        "amount_usd": state.amount_usd,
    }).encode()
    request = urllib.request.Request(
        os.environ["DEX_TEST_SERVICES_URL"].rstrip("/") + "/payroll/payments",
        data=body, headers={"Content-Type": "application/json"}, method="POST")
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return json.loads(response.read())["payment_number"]
    except urllib.error.HTTPError as error:
        raise RuntimeError(f"payroll returned HTTP {error.code}") from error


class ExpenseClaimFlow(Flow[ClaimRequest]):
    def __init__(self) -> None:
        self.submit_claim = SubmitClaim()
        self.await_manager = AwaitManager()
        self.await_finance_director = AwaitFinanceDirector()
        self.pay_reimbursement = PayReimbursement()

    def get_steps(self) -> StepList[ClaimRequest]:
        return StepList.start_step(self.submit_claim).other_steps(
            self.await_manager, self.await_finance_director, self.pay_reimbursement)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(CLAIM, MANAGER_DECISIONS, FINANCE_DECISIONS)

    @rpc(timeout=timedelta(seconds=10), lock_attributes=(CLAIM.lock(),))
    def decide_claim(self, context: Context, request: DecisionRequest) -> RPCResult[DecisionOutcome]:
        """Atomically check-and-claim the decision; only one decision ever counts."""
        state = CLAIM.get(context)

        def refuse(reason: str) -> RPCResult[DecisionOutcome]:
            return RPCResult(DecisionOutcome(False, reason, state.status))

        if request.role not in (MANAGER, FINANCE_DIRECTOR):
            return refuse(f"unknown role {request.role!r}")
        if state.awaiting == "":
            return refuse("not accepted: the claim has already been decided")
        if request.role != state.awaiting:
            if request.role == MANAGER:
                return refuse("not accepted: the claim was escalated; only the finance director can decide it")
            return refuse("not accepted: the claim is still with the manager")
        if request.role == MANAGER and request.actor != state.manager:
            return refuse("not accepted: only the employee's manager can decide this claim")
        record = DecisionRecord(request.role, request.actor, request.approved, request.comment)
        new_state = replace(
            state, decision=record, awaiting="", status=APPROVED if request.approved else REJECTED)
        CLAIM.set(context, new_state)
        (MANAGER_DECISIONS if request.role == MANAGER else FINANCE_DECISIONS).publish(context, record)
        return RPCResult(DecisionOutcome(True, "accepted", new_state.status))
