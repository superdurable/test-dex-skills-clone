"""Durable expense approval and reimbursement."""

import json
import logging
from dataclasses import dataclass, replace
from datetime import datetime, timedelta, timezone
from math import ceil
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

from dex import (
    Attribute, Channel, Context, Flow, FlowConfig, IdReusePolicy,
    PersistenceSchema, RetryPolicy, RPCResult, StartFlowOptions,
    Step, StepDecision, StepDurability, StepList, StepOptions, Timer, Wait,
    dead_end, force_fail, go_to, rpc,
)

MANAGER_WINDOW = timedelta(days=3)
AUTO_APPROVAL_LIMIT = 500
LOG = logging.getLogger(__name__)


@dataclass(frozen=True)
class Claim:
    claim_number: str
    employee: str
    manager: str
    amount_usd: float
    description: str


@dataclass(frozen=True)
class Decision:
    actor: str
    role: str
    outcome: str
    comment: str | None = None


@dataclass(frozen=True)
class DecisionResult:
    accepted: bool
    reason: str | None = None


@dataclass(frozen=True)
class ClaimState:
    claim: Claim
    finance_director: str
    status: str
    manager_deadline: datetime | None = None
    decision: Decision | None = None

    def current(self) -> "ClaimState":
        if (
            self.status == "pending_manager"
            and self.manager_deadline is not None
            and datetime.now(timezone.utc) >= self.manager_deadline
        ):
            return replace(self, status="pending_finance_director")
        return self


STATE = Attribute("claim-state", ClaimState)
PAYMENT_NUMBER = Attribute("payroll-payment-number", str)
DECIDED = Channel("decision-recorded", type(None))


def submission_options(claim: Claim, director: str, request_id: str) -> StartFlowOptions:
    if claim.amount_usd <= AUTO_APPROVAL_LIMIT:
        state = ClaimState(claim, director, "approved")
    else:
        deadline = datetime.now(timezone.utc) + MANAGER_WINDOW
        state = ClaimState(claim, director, "pending_manager", manager_deadline=deadline)
    return StartFlowOptions(
        id_reuse_policy=IdReusePolicy.DISALLOW,
        ignore_already_started=True,
        request_id=request_id,
        config_override=FlowConfig(step_durability=StepDurability.SYNC),
    ).with_attribute(STATE, state)


def claim_state(context: Context) -> ClaimState:
    state = STATE.get(context)
    if state is None:
        raise RuntimeError("Claim state was missing at Flow start")
    return state


def seconds_until(deadline: datetime) -> int:
    return max(0, ceil((deadline - datetime.now(timezone.utc)).total_seconds()))


# dex:group group-id:submission group-label:"Submission"
# dex:explanation text:"Route automatically approved claims to payroll and larger claims to review."
class RouteClaim(Step[Claim]):
    def execute(self, context: Context, input: Claim) -> StepDecision:
        if input.amount_usd <= AUTO_APPROVAL_LIMIT:
            return go_to(ReimburseClaim, None)
        return go_to(AwaitManager, None)


# dex:group group-id:review group-label:"Review"
# dex:explanation text:"Wait for the decision or move the claim to the finance director after 72 hours."
class AwaitManager(Step[None]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE.lock(),))

    def wait_for(self, context: Context, input: None) -> Wait:
        deadline = claim_state(context).manager_deadline
        if deadline is None:
            raise RuntimeError("Manager review requires a deadline")
        return Wait.any_of(
            DECIDED.for_one(),
            Timer.by_duration(
                timedelta(seconds=seconds_until(deadline)), condition_id="manager-deadline"
            ),
        )

    def execute(self, context: Context, input: None) -> StepDecision:
        # A decision can commit after the Timer fires but before this Step takes the lock.
        state = claim_state(context)
        if state.status == "approved":
            return go_to(ReimburseClaim, None)
        if state.status == "rejected":
            return dead_end()
        if context.has_timer_fired():
            STATE.set(context, replace(state, status="pending_finance_director"))
            return go_to(AwaitFinanceDirector, None)
        raise RuntimeError("Decision signal arrived without a recorded decision")


# dex:group group-id:review group-label:"Review"
# dex:explanation text:"Wait for the finance director's decision without a deadline."
class AwaitFinanceDirector(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(DECIDED.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        state = claim_state(context)
        if state.status == "approved":
            return go_to(ReimburseClaim, None)
        if state.status == "rejected":
            return dead_end()
        raise RuntimeError("Decision signal arrived without a recorded decision")


class PermanentPayrollError(Exception):
    pass


def pay_claim(base_url: str, reference: str, claim: Claim) -> str:
    payload = {
        "reference": reference,
        "claim_number": claim.claim_number,
        "employee": claim.employee,
        "amount_usd": claim.amount_usd,
    }
    request = Request(
        f"{base_url}/payroll/payments",
        data=json.dumps(payload, allow_nan=False).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urlopen(request, timeout=8) as response:
            result = json.load(response)
    except HTTPError as error:
        error.close()
        if 400 <= error.code < 500 and error.code not in (408, 425, 429):
            raise PermanentPayrollError(f"Payroll rejected the request (HTTP {error.code})") from error
        raise RuntimeError(f"Payroll returned HTTP {error.code}") from error
    except (URLError, OSError) as error:
        raise RuntimeError("Payroll request failed") from error
    if not isinstance(result, dict) or result.get("reference") != reference:
        raise RuntimeError("Payroll response did not match the request reference")
    payment_number = result.get("payment_number")
    if not isinstance(payment_number, str) or not payment_number.strip():
        raise RuntimeError("Payroll response was missing a payment number")
    return payment_number


# dex:group group-id:payroll group-label:"Payroll"
# dex:explanation text:"Pay with the claim's stable reference and save the payment number."
class ReimburseClaim(Step[None]):
    def __init__(self, payroll_url: str) -> None:
        self.payroll_url = payroll_url

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=20),
            execute_retry=RetryPolicy(
                initial_interval=timedelta(seconds=1),
                maximum_interval=timedelta(minutes=2),
                total_duration=timedelta(minutes=30),
            ),
        ).on_execute_failure_proceed_to(PayrollCooldown)

    def execute(self, context: Context, input: None) -> StepDecision:
        state = claim_state(context)
        try:
            number = pay_claim(self.payroll_url, context.flow_id, state.claim)
        except PermanentPayrollError as error:
            return force_fail(str(error))
        PAYMENT_NUMBER.set(context, number)
        return dead_end()


# dex:group group-id:payroll group-label:"Payroll"
# dex:explanation text:"Wait before starting another payroll retry window."
class PayrollCooldown(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        LOG.warning("Payroll retry window exhausted for %s", context.flow_id)
        return Wait.until(Timer.by_duration(timedelta(minutes=2), condition_id="payroll-cooldown"))

    def execute(self, context: Context, input: None) -> StepDecision:
        return go_to(ReimburseClaim, None)


class ExpenseClaimFlow(Flow[Claim]):
    def __init__(self, payroll_url: str) -> None:
        self.route_claim = RouteClaim()
        self.await_manager = AwaitManager()
        self.await_finance_director = AwaitFinanceDirector()
        self.reimburse_claim = ReimburseClaim(payroll_url)
        self.payroll_cooldown = PayrollCooldown()

    def get_steps(self) -> StepList[Claim]:
        return StepList.start_step(self.route_claim).other_steps(
            self.await_manager, self.await_finance_director,
            self.reimburse_claim, self.payroll_cooldown,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATE, PAYMENT_NUMBER, DECIDED)

    @rpc(lock_attributes=(STATE.lock(),))
    def submit_decision(self, context: Context, input: Decision) -> RPCResult[DecisionResult]:
        state = claim_state(context).current()
        if state.status not in ("pending_manager", "pending_finance_director"):
            return RPCResult(DecisionResult(False, "The claim has already been decided."))
        role = "manager" if state.status == "pending_manager" else "finance_director"
        actor = state.claim.manager if role == "manager" else state.finance_director
        if input.role != role or input.actor != actor:
            return RPCResult(DecisionResult(
                False, f"The claim is awaiting its {role.replace('_', ' ')}."
            ))
        if input.outcome not in ("approved", "rejected"):
            return RPCResult(DecisionResult(False, "The decision must approve or reject the claim."))
        STATE.set(context, replace(state, status=input.outcome, decision=input))
        DECIDED.publish(context, None)
        return RPCResult(DecisionResult(True))
