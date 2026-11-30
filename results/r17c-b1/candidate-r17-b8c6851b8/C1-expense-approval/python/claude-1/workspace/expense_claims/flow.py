"""ExpenseClaimFlow: one durable run per expense claim (Flow ID = "claim-<number>")."""
from __future__ import annotations

import os
from dataclasses import dataclass
from datetime import timedelta

import httpx
from dex import (
    AsyncContext, Attribute, Channel, Context, Flow, PersistenceSchema, RetryPolicy,
    RPCResult, Step, StepDecision, StepList, StepOptions, Timer, Wait, go_to,
    graceful_complete, rpc,
)

AUTO_APPROVAL_LIMIT_USD = 500
# Manager has 3 days; overridable only for local experiments.
MANAGER_DEADLINE = timedelta(seconds=int(os.environ.get("EXPENSE_MANAGER_DEADLINE_SECONDS", 3 * 24 * 3600)))

# Statuses visible to readers.
PENDING_MANAGER = "PENDING_MANAGER"
PENDING_FINANCE_DIRECTOR = "PENDING_FINANCE_DIRECTOR"
APPROVED = "APPROVED"          # approved, reimbursement not yet confirmed
REJECTED = "REJECTED"
PAID = "PAID"
PAYMENT_FAILED = "PAYMENT_FAILED"

# Who may decide right now.
STAGE_MANAGER = "manager"
STAGE_FINANCE_DIRECTOR = "finance_director"
STAGE_DECIDED = "decided"

ROLE_MANAGER = "manager"
ROLE_FINANCE_DIRECTOR = "finance_director"
ROLE_AUTOMATIC = "automatic"


@dataclass(frozen=True)
class Claim:
    claim_number: str
    employee: str
    manager: str
    amount_usd: float
    description: str


@dataclass(frozen=True)
class Decision:
    role: str          # manager | finance_director | automatic
    actor: str
    approved: bool
    comment: str


@dataclass(frozen=True)
class DecisionRequest:
    role: str
    actor: str
    approve: bool
    comment: str = ""


@dataclass(frozen=True)
class DecisionReceipt:
    accepted: bool
    reason: str
    status: str


CLAIM = Attribute("claim", Claim)
STATUS = Attribute("status", str)
STAGE = Attribute("stage", str)
DECISION = Attribute("decision", Decision)
PAYMENT_NUMBER = Attribute("payment-number", str)
DECISION_MADE = Channel("decision-made", str)


def payroll_url() -> str:
    return os.environ["DEX_TEST_SERVICES_URL"].rstrip("/") + "/payroll/payments"


class Intake(Step[Claim]):
    """Auto-approves small claims; routes larger ones to the manager."""

    def execute(self, context: Context, input: Claim) -> StepDecision:
        if input.amount_usd <= AUTO_APPROVAL_LIMIT_USD:
            DECISION.set(context, Decision(ROLE_AUTOMATIC, "system", True, "auto-approved (<= 500 USD)"))
            STAGE.set(context, STAGE_DECIDED)
            STATUS.set(context, APPROVED)
            return go_to(Reimburse, input)
        STAGE.set(context, STAGE_MANAGER)
        STATUS.set(context, PENDING_MANAGER)
        return go_to(AwaitManager, input)


class AwaitManager(Step[Claim]):
    """Manager decision, racing a 3-day timer. Shares the STAGE lock with decide_claim."""

    def wait_for(self, context: Context, input: Claim) -> Wait:
        return Wait.any_of(DECISION_MADE.for_one(), Timer.by_duration(MANAGER_DEADLINE))

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STAGE.lock(),))

    def execute(self, context: Context, input: Claim) -> StepDecision:
        # Under the lock: a decision admitted before this point counts, even if the timer won.
        if STAGE.get(context) == STAGE_DECIDED:
            return _route_decision(context, input)
        if context.has_timer_fired():
            STAGE.set(context, STAGE_FINANCE_DIRECTOR)
            STATUS.set(context, PENDING_FINANCE_DIRECTOR)
            return go_to(AwaitFinanceDirector, input)
        return go_to(AwaitManager, input)


class AwaitFinanceDirector(Step[Claim]):
    """Finance director decision; no deadline."""

    def wait_for(self, context: Context, input: Claim) -> Wait:
        return Wait.until(DECISION_MADE.for_one())

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STAGE.lock(),))

    def execute(self, context: Context, input: Claim) -> StepDecision:
        if STAGE.get(context) == STAGE_DECIDED:
            return _route_decision(context, input)
        return go_to(AwaitFinanceDirector, input)


def _route_decision(context: Context, claim: Claim) -> StepDecision:
    decision = DECISION.get(context)
    if decision is not None and decision.approved:
        return go_to(Reimburse, claim)
    return graceful_complete(REJECTED)


class MarkPaymentFailed(Step[Claim]):
    def execute(self, context: Context, input: Claim) -> StepDecision:
        STATUS.set(context, PAYMENT_FAILED)
        return graceful_complete(PAYMENT_FAILED)


class Reimburse(Step[Claim]):
    """Pay through payroll. The reference is derived from the claim number, so every retry,
    including one after a 504 that already applied, is the same single payment."""

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=30),
            execute_retry=RetryPolicy(
                initial_interval=timedelta(seconds=2),
                backoff_coefficient=2.0,
                maximum_interval=timedelta(minutes=5),
                total_duration=timedelta(days=14),  # payroll can be down for hours
            ),
        ).on_execute_failure_proceed_to(MarkPaymentFailed)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: Claim
    ) -> StepDecision:
        body = {
            "reference": f"expense-claim-{input.claim_number}",
            "claim_number": input.claim_number,
            "employee": input.employee,
            "amount_usd": input.amount_usd,
        }
        async with httpx.AsyncClient(timeout=20.0) as http:
            response = await http.post(payroll_url(), json=body)
        # 503 / 504 / anything else raises -> Dex retries with the same reference.
        response.raise_for_status()
        number = response.json()["payment_number"]
        PAYMENT_NUMBER.set(context, number)
        STATUS.set(context, PAID)
        return graceful_complete(number)


class ExpenseClaimFlow(Flow[Claim]):
    def __init__(self) -> None:
        self.intake = Intake()
        self.await_manager = AwaitManager()
        self.await_finance_director = AwaitFinanceDirector()
        self.reimburse = Reimburse()
        self.mark_payment_failed = MarkPaymentFailed()

    def get_steps(self) -> StepList[Claim]:
        return StepList.start_step(self.intake).other_steps(
            self.await_manager, self.await_finance_director, self.reimburse, self.mark_payment_failed
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(CLAIM, STATUS, STAGE, DECISION, PAYMENT_NUMBER, DECISION_MADE)

    @rpc(timeout=timedelta(seconds=10), lock_attributes=(STAGE.lock(),))
    def decide_claim(self, context: Context, request: DecisionRequest) -> RPCResult[DecisionReceipt]:
        """Record a decision. Exactly one decision is accepted; others are told it was not."""
        stage = STAGE.get(context)
        claim = CLAIM.get(context)
        status = STATUS.get(context) or ""

        def refuse(reason: str) -> RPCResult[DecisionReceipt]:
            return RPCResult(DecisionReceipt(False, reason, status))

        if stage == STAGE_DECIDED:
            return refuse("decision not accepted: the claim has already been decided")
        if request.role != stage:
            return refuse(f"decision not accepted: the claim is currently with the {stage}")
        if request.role == ROLE_MANAGER and (claim is None or request.actor != claim.manager):
            return refuse("decision not accepted: only the employee's manager may decide at this stage")
        outcome = APPROVED if request.approve else REJECTED
        DECISION.set(context, Decision(request.role, request.actor, request.approve, request.comment))
        STAGE.set(context, STAGE_DECIDED)
        STATUS.set(context, outcome)
        DECISION_MADE.publish(context, request.role)
        return RPCResult(DecisionReceipt(True, "decision accepted", outcome))
