"""Durable expense approval and payroll reimbursement."""

import asyncio
import hashlib
import json
import logging
import math
from dataclasses import dataclass, replace
from datetime import datetime, timedelta, timezone
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

from dex import (
    AsyncContext,
    Attribute,
    Context,
    Flow,
    PersistenceSchema,
    RetryPolicy,
    RPCResult,
    Step,
    StepDecision,
    StepDurability,
    StepList,
    StepMovement,
    StepOptions,
    Timer,
    Wait,
    dead_end,
    go_to,
    rpc,
)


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
    role: str
    actor: str
    outcome: str
    comment: str | None = None


@dataclass(frozen=True)
class DecisionReply:
    accepted: bool
    status: str
    reason: str | None = None


@dataclass(frozen=True)
class ClaimState:
    claim: Claim
    status: str
    manager_deadline: str | None = None
    decision: Decision | None = None


STATE = Attribute("claim-state", ClaimState)
PAYMENT_NUMBER = Attribute("payroll-payment-number", str)
PAYROLL_ERROR = Attribute("payroll-error", str)


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def claim_id(claim_number: str) -> str:
    digest = hashlib.sha256(claim_number.encode("utf-8")).hexdigest()
    return f"expense-{digest}"


def initial_state(claim: Claim) -> ClaimState:
    if claim.amount_cents <= 50_000:
        return ClaimState(claim, "approved")
    return ClaimState(claim, "awaiting_manager", (utc_now() + timedelta(days=3)).isoformat())


def manager_deadline(state: ClaimState) -> datetime:
    if state.manager_deadline is None:
        raise ValueError("Claim has no manager deadline")
    return datetime.fromisoformat(state.manager_deadline)


def current_status(state: ClaimState, payment_number: str | None) -> str:
    if payment_number is not None:
        return "paid"
    if state.status == "awaiting_manager" and utc_now() >= manager_deadline(state):
        return "awaiting_finance_director"
    return state.status


# dex:group group-id:approval group-label:"Approval"
# dex:explanation text:"Route a newly submitted claim to its manager or to payroll."
class RouteClaim(Step[Claim]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE.lock(),))

    def execute(self, context: Context, input: Claim) -> StepDecision:
        if input.amount_cents <= 50_000:
            return go_to(ReimburseClaim, input)
        state = STATE.get(context)
        if state.status == "awaiting_manager":
            return go_to(EscalateClaim, manager_deadline(state).isoformat())
        return dead_end()


# dex:group group-id:approval group-label:"Approval"
# dex:explanation text:"Give the finance director authority when the manager deadline expires."
class EscalateClaim(Step[str]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE.lock(),))

    def wait_for(self, context: Context, input: str) -> Wait:
        remaining = datetime.fromisoformat(input) - utc_now()
        delay = timedelta(seconds=max(0, math.ceil(remaining.total_seconds())))
        return Wait.until(Timer.by_duration(delay, condition_id="manager-deadline"))

    def execute(self, context: Context, input: str) -> StepDecision:
        state = STATE.get(context)
        if state.status == "awaiting_manager":
            STATE.set(context, replace(state, status="awaiting_finance_director"))
        return dead_end()


class PayrollRequestRejected(Exception):
    """Payroll returned a client error for this payment request."""


def post_payment(base_url: str, claim: Claim) -> str:
    reference = f"{claim_id(claim.claim_number)}-payroll"
    # Send the exact cents as a JSON number, without a binary-float conversion.
    dollars, cents = divmod(claim.amount_cents, 100)
    body = (
        f'{{"reference": {json.dumps(reference)}, '
        f'"claim_number": {json.dumps(claim.claim_number)}, '
        f'"employee": {json.dumps(claim.employee)}, '
        f'"amount_usd": {dollars}.{cents:02d}}}'
    )
    request = Request(
        f"{base_url}/payroll/payments",
        data=body.encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urlopen(request, timeout=10) as response:
            result = json.load(response)
    except HTTPError as error:
        code = error.code
        error.close()
        if code in (400, 401, 403, 404, 405, 422):
            raise PayrollRequestRejected(f"Payroll rejected the request (HTTP {code})") from error
        raise RuntimeError(f"Payroll returned HTTP {code}") from error
    except (URLError, OSError, ValueError) as error:
        raise RuntimeError("Payroll response unavailable or unreadable") from error

    if isinstance(result, dict) and result.get("reference") == reference:
        number = result.get("payment_number")
        if isinstance(number, str) and number:
            return number
    raise RuntimeError("Payroll response did not confirm the payment reference and number")


# dex:group group-id:payroll group-label:"Payroll"
# dex:explanation text:"Reimburse the approved claim and save the confirmed payment number."
class ReimburseClaim(Step[Claim]):
    def __init__(self, payroll_url: str | None) -> None:
        self.payroll_url = payroll_url

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=25),
            execute_durability=StepDurability.SYNC,
            execute_retry=RetryPolicy(
                initial_interval=timedelta(seconds=1),
                backoff_coefficient=2,
                maximum_interval=timedelta(minutes=2),
                total_duration=timedelta(hours=12),
            ),
        ).on_execute_failure_proceed_to(RetryPayroll)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: Claim
    ) -> StepDecision:
        assert self.payroll_url is not None
        try:
            number = await asyncio.to_thread(post_payment, self.payroll_url, input)
        except PayrollRequestRejected as error:
            PAYROLL_ERROR.set(context, str(error))
            return dead_end()

        PAYMENT_NUMBER.set(context, number)
        return dead_end()


# dex:group group-id:payroll group-label:"Payroll"
# dex:explanation text:"Open another payroll retry window after the previous attempts ran out."
class RetryPayroll(Step[Claim]):
    def wait_for(self, context: Context, input: Claim) -> Wait:
        logging.warning("Payroll retry window exhausted for %s", context.flow_id)
        return Wait.until(Timer.by_duration(timedelta(minutes=2)))

    def execute(self, context: Context, input: Claim) -> StepDecision:
        return go_to(ReimburseClaim, input)


class ExpenseClaimFlow(Flow[Claim]):
    def __init__(self, payroll_url: str | None = None) -> None:
        self.route_claim = RouteClaim()
        self.escalate_claim = EscalateClaim()
        self.reimburse_claim = ReimburseClaim(payroll_url)
        self.retry_payroll = RetryPayroll()

    def get_steps(self) -> StepList[Claim]:
        return StepList.start_step(self.route_claim).other_steps(
            self.escalate_claim, self.reimburse_claim, self.retry_payroll
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATE, PAYMENT_NUMBER, PAYROLL_ERROR)

    @rpc(lock_attributes=(STATE.lock(),))
    def decide(self, context: Context, input: Decision) -> RPCResult[DecisionReply]:
        state = STATE.get(context)
        status = current_status(state, PAYMENT_NUMBER.get(context))
        if status == "awaiting_manager":
            expected_role, expected_actor = "manager", state.claim.manager
        elif status == "awaiting_finance_director":
            expected_role, expected_actor = "finance_director", state.claim.finance_director
        else:
            return RPCResult(DecisionReply(False, status, "claim already decided"))

        if (input.role, input.actor) != (expected_role, expected_actor):
            return RPCResult(DecisionReply(False, status, "decision is not from the assigned approver"))
        if input.outcome not in ("approved", "rejected"):
            return RPCResult(DecisionReply(False, status, "invalid decision outcome"))

        STATE.set(context, replace(state, status=input.outcome, decision=input))
        movements = ()
        if input.outcome == "approved":
            movements = (StepMovement.of(ReimburseClaim, state.claim),)
        return RPCResult(
            DecisionReply(True, input.outcome), next_steps=movements
        ).with_canceling_steps(EscalateClaim)
