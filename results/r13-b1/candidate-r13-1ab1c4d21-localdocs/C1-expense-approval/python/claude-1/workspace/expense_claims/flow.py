"""Expense claim approval and reimbursement, as one Dex Flow per claim.

Flow ID == claim number. See README.md for the model and assumptions.
"""
import json
import os
import urllib.error
import urllib.request
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    Attribute, Channel, Context, Flow, PersistenceSchema, RPCResult, RetryPolicy,
    Step, StepDecision, StepList, StepOptions, Timer, Wait, go_to,
    graceful_complete, rpc,
)

AUTO_APPROVAL_LIMIT_USD = 500.0
MANAGER_DEADLINE = timedelta(days=3)
MANAGER_TIMER_ID = "manager-deadline"

# Status values (the "current state" employees, managers and the director see)
PENDING_MANAGER = "pending_manager"
PENDING_FINANCE_DIRECTOR = "pending_finance_director"
APPROVED = "approved"
REJECTED = "rejected"
PAID = "paid"

MANAGER = "manager"
FINANCE_DIRECTOR = "finance_director"


@dataclass(frozen=True)
class Claim:
    claim_number: str
    employee: str
    manager: str
    amount_usd: float
    description: str


@dataclass(frozen=True)
class Decision:
    role: str  # "manager", "finance_director", or "auto"
    decided_by: str
    approved: bool
    comment: str = ""


@dataclass(frozen=True)
class DecisionRequest:
    role: str  # "manager" or "finance_director"
    actor: str
    approve: bool
    comment: str = ""


@dataclass(frozen=True)
class DecisionResult:
    accepted: bool
    reason: str
    status: str


CLAIM = Attribute("claim", Claim)
STATUS = Attribute("status", str)
DECISION = Attribute("decision", Decision)  # the one decision that counts
PAYMENT_NUMBER = Attribute("payment-number", str)
PAYMENT_NOTE = Attribute("payment-note", str)
MANAGER_WAKE = Channel("manager-decided", bool)
DIRECTOR_WAKE = Channel("director-decided", bool)

# Decisions and the escalation both change STATUS only under this lock.
STATUS_LOCK = STATUS.lock()
SHORT_RETRY = RetryPolicy(maximum_attempts=3, total_duration=timedelta(minutes=2))


# dex:group group-id:intake group-label:"Intake"
# dex:explanation text:"Record the claim and auto-approve claims of 500 USD or less."
class SubmitClaim(Step[Claim]):
    def execute(self, context: Context, input: Claim) -> StepDecision:
        CLAIM.set(context, input)
        if input.amount_usd <= AUTO_APPROVAL_LIMIT_USD:
            DECISION.set(context, Decision("auto", "system", True, "auto-approved (<= 500 USD)"))
            STATUS.set(context, APPROVED)
            return go_to(PayClaim, input)
        STATUS.set(context, PENDING_MANAGER)
        return go_to(AwaitManager, input)


# dex:group group-id:approval group-label:"Approval"
# dex:explanation text:"Wait up to 3 days for the manager, then escalate to the finance director."
class AwaitManager(Step[Claim]):
    def wait_for(self, context: Context, input: Claim) -> Wait:
        return Wait.any_of(
            MANAGER_WAKE.for_one(),
            Timer.by_duration(MANAGER_DEADLINE, condition_id=MANAGER_TIMER_ID),
        )

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATUS_LOCK,),
                           execute_retry=SHORT_RETRY,
                           execute_method_timeout=timedelta(seconds=30))

    def execute(self, context: Context, input: Claim) -> StepDecision:
        status = STATUS.get(context)
        if status == PENDING_MANAGER:
            # Nobody decided before the deadline: the finance director takes over.
            # Under the lock, so a manager decision can no longer be accepted.
            STATUS.set(context, PENDING_FINANCE_DIRECTOR)
            return go_to(AwaitFinanceDirector, input)
        if status == APPROVED:
            return go_to(PayClaim, input)
        return graceful_complete(status)


# dex:group group-id:approval group-label:"Approval"
# dex:explanation text:"Wait without deadline for the finance director's decision."
class AwaitFinanceDirector(Step[Claim]):
    def wait_for(self, context: Context, input: Claim) -> Wait:
        return Wait.until(DIRECTOR_WAKE.for_one())

    def execute(self, context: Context, input: Claim) -> StepDecision:
        if STATUS.get(context) == APPROVED:
            return go_to(PayClaim, input)
        return graceful_complete(STATUS.get(context))


def _pay(claim: Claim) -> str:
    base = os.environ["DEX_TEST_SERVICES_URL"].rstrip("/")
    body = json.dumps({
        # Stable business reference: every retry or repeat is one payment.
        "reference": f"expense-claim-{claim.claim_number}",
        "claim_number": claim.claim_number,
        "employee": claim.employee,
        "amount_usd": claim.amount_usd,
    }).encode()
    req = urllib.request.Request(base + "/payroll/payments", data=body, method="POST",
                                 headers={"Content-Type": "application/json"})
    # HTTP 503/504, timeouts and connection errors raise and are retried by Dex.
    with urllib.request.urlopen(req, timeout=30) as resp:
        return json.loads(resp.read())["payment_number"]


# dex:group group-id:payment group-label:"Reimbursement"
# dex:explanation text:"Pay the approved claim through payroll with a stable reference, retrying until paid."
class PayClaim(Step[Claim]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=60),
            heartbeat_timeout=timedelta(minutes=2),
            execute_retry=RetryPolicy(
                initial_interval=timedelta(seconds=5), backoff_coefficient=2.0,
                maximum_interval=timedelta(minutes=5), total_duration=timedelta(hours=12)),
        ).on_execute_failure_proceed_to(PayLater)

    def execute(self, context: Context, input: Claim) -> StepDecision:
        number = _pay(input)
        PAYMENT_NUMBER.set(context, number)
        PAYMENT_NOTE.set(context, "")
        STATUS.set(context, PAID)
        return graceful_complete(number)


# dex:group group-id:payment group-label:"Reimbursement"
# dex:explanation text:"Payroll stayed unavailable for hours: wait an hour, then try the same payment again."
class PayLater(Step[Claim]):
    def wait_for(self, context: Context, input: Claim) -> Wait:
        PAYMENT_NOTE.set(context, "payroll unavailable; will retry")
        return Wait.until(Timer.by_duration(timedelta(hours=1)))

    def execute(self, context: Context, input: Claim) -> StepDecision:
        return go_to(PayClaim, input)


class ExpenseClaimFlow(Flow[Claim]):
    def __init__(self) -> None:
        self.submit = SubmitClaim()
        self.await_manager = AwaitManager()
        self.await_director = AwaitFinanceDirector()
        self.pay = PayClaim()
        self.pay_later = PayLater()

    def get_steps(self) -> StepList[Claim]:
        return StepList.start_step(self.submit).other_steps(
            self.await_manager, self.await_director, self.pay, self.pay_later)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(CLAIM, STATUS, DECISION, PAYMENT_NUMBER, PAYMENT_NOTE,
                                    MANAGER_WAKE, DIRECTOR_WAKE)

    @rpc(timeout=timedelta(seconds=10), is_transactional=True, lock_attributes=(STATUS_LOCK,))
    def decide_claim(self, context: Context, request: DecisionRequest) -> RPCResult[DecisionResult]:
        """Record one approve/reject decision; only the first valid one counts."""
        status = STATUS.get(context)

        def refuse(reason: str) -> RPCResult[DecisionResult]:
            return RPCResult(DecisionResult(False, reason, status))

        if request.role == MANAGER:
            claim = CLAIM.get(context)
            if status != PENDING_MANAGER:
                return refuse("not accepted: the claim is no longer awaiting the manager"
                              if status != PENDING_FINANCE_DIRECTOR else
                              "not accepted: the claim moved to the finance director")
            if claim is None or request.actor != claim.manager:
                return refuse("not accepted: only the employee's manager may decide")
            wake = MANAGER_WAKE
        elif request.role == FINANCE_DIRECTOR:
            if status != PENDING_FINANCE_DIRECTOR:
                return refuse("not accepted: the claim is not awaiting the finance director"
                              if status in (PENDING_MANAGER, "submitted") else
                              "not accepted: the claim was already decided")
            wake = DIRECTOR_WAKE
        else:
            return refuse("not accepted: unknown role")
        new_status = APPROVED if request.approve else REJECTED
        DECISION.set(context, Decision(request.role, request.actor, request.approve, request.comment))
        STATUS.set(context, new_status)
        wake.publish(context, request.approve)
        return RPCResult(DecisionResult(True, "accepted", new_status))
