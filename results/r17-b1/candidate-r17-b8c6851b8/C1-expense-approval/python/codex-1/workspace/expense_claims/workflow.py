"""Dex workflow and durable state for one expense claim."""

from dataclasses import asdict, dataclass, replace
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from enum import StrEnum
from hashlib import sha256
from math import ceil
from urllib.request import Request, urlopen

import simplejson as json
from dex import (
    Attribute,
    Channel,
    Context,
    Flow,
    IdReusePolicy,
    PersistenceSchema,
    RetryPolicy,
    RPCResult,
    StartFlowOptions,
    Step,
    StepDecision,
    StepList,
    StepOptions,
    Timer,
    Wait,
    dead_end,
    go_to,
    rpc,
)

AUTO_APPROVAL_LIMIT_CENTS = 50_000
MANAGER_WINDOW = timedelta(days=3)


class Status(StrEnum):
    PENDING_MANAGER = "pending_manager"
    PENDING_FINANCE_DIRECTOR = "pending_finance_director"
    APPROVED = "approved"
    REJECTED = "rejected"
    PAID = "paid"


class Role(StrEnum):
    MANAGER = "manager"
    FINANCE_DIRECTOR = "finance_director"


class Outcome(StrEnum):
    APPROVE = "approve"
    REJECT = "reject"


@dataclass(frozen=True)
class Claim:
    claim_number: str
    employee: str
    manager: str
    amount_cents: int
    description: str

    def __post_init__(self) -> None:
        if any(not value.strip() for value in (
            self.claim_number, self.employee, self.manager, self.description
        )):
            raise ValueError("Claim number, employee, manager and description are required")
        if not 0 < self.amount_cents < 2**63:
            raise ValueError("Amount must be positive and fit in signed 64-bit cents")

    @property
    def amount_usd(self) -> Decimal:
        return Decimal(self.amount_cents).scaleb(-2)


@dataclass(frozen=True)
class Assignment:
    finance_director: str
    manager_deadline: datetime | None


@dataclass(frozen=True)
class Decision:
    role: Role
    actor: str
    outcome: Outcome
    comment: str | None = None


@dataclass(frozen=True)
class Review:
    status: Status
    decision: Decision | None = None
    decided_at: datetime | None = None

    def status_at(self, assignment: Assignment, now: datetime) -> Status:
        deadline = assignment.manager_deadline
        if self.status == Status.PENDING_MANAGER and deadline is not None and now >= deadline:
            return Status.PENDING_FINANCE_DIRECTOR
        return self.status


@dataclass(frozen=True)
class DecisionReply:
    accepted: bool
    reason: str


CLAIM = Attribute("claim", Claim)
ASSIGNMENT = Attribute("assignment", Assignment)
REVIEW = Attribute("review", Review, writes_require_lock=True)
PAYMENT_NUMBER = Attribute("payroll_payment_number", str)
DECISION_RECORDED = Channel("decision_recorded", bool)


def claim_id(claim_number: str) -> str:
    return "expense-claim-" + sha256(claim_number.encode()).hexdigest()


def claim_start_options(
    claim: Claim, finance_director: str, submitted_at: datetime
) -> StartFlowOptions:
    if not finance_director.strip():
        raise ValueError("Finance director identity is required")
    manual = claim.amount_cents > AUTO_APPROVAL_LIMIT_CENTS
    assignment = Assignment(
        finance_director, submitted_at + MANAGER_WINDOW if manual else None
    )
    review = Review(Status.PENDING_MANAGER if manual else Status.APPROVED)
    request = json.dumps([asdict(claim), finance_director], sort_keys=True)
    return (
        StartFlowOptions(
            id_reuse_policy=IdReusePolicy.DISALLOW,
            ignore_already_started=True,
            request_id=sha256(request.encode()).hexdigest(),
        )
        .with_attribute(CLAIM, claim)
        .with_attribute(ASSIGNMENT, assignment)
        .with_attribute(REVIEW, review)
    )


# dex:group group-id:manager-review group-label:"Manager review"
# dex:explanation text:"Route automatic approvals to payroll and give the manager three days to decide larger claims."
class ReviewClaim(Step[Claim]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(REVIEW.lock(),))

    def wait_for(self, context: Context, input: Claim) -> Wait:
        deadline = ASSIGNMENT.get(context).manager_deadline
        if deadline is None:
            return Wait.skip_immediately()
        seconds = max(0, ceil((deadline - datetime.now(UTC)).total_seconds()))
        return Wait.any_of(
            DECISION_RECORDED.for_one(),
            Timer.by_duration(timedelta(seconds=seconds)),
        )

    def execute(self, context: Context, input: Claim) -> StepDecision:
        review = REVIEW.get(context)
        if review.status == Status.APPROVED:
            return go_to(ReimburseClaim, input)
        if review.status == Status.REJECTED:
            return dead_end()
        if not context.has_timer_fired():
            raise RuntimeError("Review woke without a decision or deadline")
        REVIEW.set(context, replace(review, status=Status.PENDING_FINANCE_DIRECTOR))
        return go_to(AwaitFinanceDecision, input)


# dex:group group-id:finance-review group-label:"Finance review"
# dex:explanation text:"Wait for the finance director to decide an escalated claim."
class AwaitFinanceDecision(Step[Claim]):
    def wait_for(self, context: Context, input: Claim) -> Wait:
        return Wait.until(DECISION_RECORDED.for_one())

    def execute(self, context: Context, input: Claim) -> StepDecision:
        if REVIEW.get(context).status == Status.APPROVED:
            return go_to(ReimburseClaim, input)
        return dead_end()


# dex:group group-id:payroll group-label:"Payroll"
# dex:explanation text:"Reimburse the approved claim and record the payroll payment number."
class ReimburseClaim(Step[Claim]):
    def __init__(self, services_url: str) -> None:
        self.payments_url = services_url.rstrip("/") + "/payroll/payments"

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=30),
            execute_retry=RetryPolicy(
                initial_interval=timedelta(seconds=1),
                backoff_coefficient=2,
                maximum_interval=timedelta(minutes=5),
                total_duration=timedelta(hours=24),
            ),
        ).on_execute_failure_proceed_to(RetryPayroll)

    def execute(self, context: Context, input: Claim) -> StepDecision:
        reference = claim_id(input.claim_number)
        payload = json.dumps({
            "reference": reference,
            "claim_number": input.claim_number,
            "employee": input.employee,
            "amount_usd": input.amount_usd,
        }).encode()
        request = Request(
            self.payments_url, data=payload, headers={"Content-Type": "application/json"},
            method="POST",
        )
        # An HTTP error or a lost acknowledgement leaves the reference unchanged on retry.
        with urlopen(request, timeout=10) as response:
            payment = json.loads(response.read())
        number = payment.get("payment_number")
        if payment.get("reference") != reference or not isinstance(number, str) or not number:
            raise ValueError("Payroll did not confirm a payment for this claim")
        PAYMENT_NUMBER.set(context, number)
        return dead_end()


# dex:group group-id:payroll group-label:"Payroll"
# dex:explanation text:"Pause after a sustained payroll outage before starting another retry cycle."
class RetryPayroll(Step[Claim]):
    def wait_for(self, context: Context, input: Claim) -> Wait:
        return Wait.until(Timer.by_duration(timedelta(minutes=5)))

    def execute(self, context: Context, input: Claim) -> StepDecision:
        return go_to(ReimburseClaim, input)


class ExpenseClaimFlow(Flow[Claim]):
    def __init__(self, services_url: str) -> None:
        self.review = ReviewClaim()
        self.finance = AwaitFinanceDecision()
        self.reimburse = ReimburseClaim(services_url)
        self.retry_payroll = RetryPayroll()

    def get_steps(self) -> StepList[Claim]:
        return StepList.start_step(self.review).other_steps(
            self.finance, self.reimburse, self.retry_payroll
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(CLAIM, ASSIGNMENT, REVIEW, PAYMENT_NUMBER, DECISION_RECORDED)

    @rpc(lock_attributes=(REVIEW.lock(),), lock_wait=timedelta(seconds=10))
    def record_decision(self, context: Context, input: Decision) -> RPCResult[DecisionReply]:
        assignment = ASSIGNMENT.get(context)
        review = REVIEW.get(context)
        if input.role == Role.MANAGER:
            assigned_actor, required_status = CLAIM.get(context).manager, Status.PENDING_MANAGER
        else:
            assigned_actor = assignment.finance_director
            required_status = Status.PENDING_FINANCE_DIRECTOR
        if input.actor != assigned_actor:
            return RPCResult(DecisionReply(False, "actor_not_assigned_to_role"))

        now = datetime.now(UTC)
        status = review.status_at(assignment, now)
        if status in (Status.APPROVED, Status.REJECTED):
            return RPCResult(DecisionReply(False, "claim_already_decided"))
        if status != required_status:
            return RPCResult(DecisionReply(False, "decision_window_closed_or_not_open"))

        result = Status.APPROVED if input.outcome == Outcome.APPROVE else Status.REJECTED
        REVIEW.set(context, Review(result, input, now))
        DECISION_RECORDED.publish(context, True)
        return RPCResult(DecisionReply(True, "decision_recorded"))
