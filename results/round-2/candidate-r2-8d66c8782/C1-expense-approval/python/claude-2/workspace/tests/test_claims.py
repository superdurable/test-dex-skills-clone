"""Integration tests against a running `dexcli dev` Server (default 127.0.0.1:8801)."""

import asyncio
import tempfile
from datetime import timedelta
from uuid import uuid4

import pytest
import pytest_asyncio

from dex import DexServiceError, StepExecutionId, TimerId

from expense_claims.controller import ExpenseClaimController
from expense_claims.flow import (
    APPROVED, AWAITING_FINANCE_DIRECTOR, AWAITING_MANAGER, PAID, REJECTED,
    AwaitManagerDecision,
)

pytestmark = pytest.mark.asyncio(loop_scope="session")


class FlakyPayroll:
    """Fails (after possibly paying) until told to work; records every call."""

    def __init__(self) -> None:
        self.calls: list[str] = []
        self.paid: dict[str, str] = {}
        self.fail_after_paying = 2

    def reimburse(self, *, reference, employee, amount_cents, description, timeout):
        self.calls.append(reference)
        self.paid.setdefault(reference, f"PAY-{len(self.paid) + 1}")
        if self.fail_after_paying > 0:
            self.fail_after_paying -= 1
            raise TimeoutError("payroll timed out after paying")
        return self.paid[reference]


@pytest_asyncio.fixture(scope="session", loop_scope="session")
async def app():
    payroll = FlakyPayroll()
    with tempfile.TemporaryDirectory() as cache_dir:
        controller = ExpenseClaimController(payroll=payroll, blob_cache_dir=cache_dir)
        await controller.start()
        controller.payroll = payroll
        yield controller
        await controller.close()


def number() -> str:
    return uuid4().hex[:8]


async def until(app, claim, status, timeout=30):
    for _ in range(timeout * 10):
        state = await app.get_claim(claim)
        if state.status == status:
            return state
        await asyncio.sleep(0.1)
    raise AssertionError(f"{claim} stuck in {(await app.get_claim(claim)).status}")


async def test_small_claim_is_auto_approved_and_paid(app):
    app.payroll.fail_after_paying = 0
    n = number()
    await app.submit_claim(n, "alice", "bob", "500.00", "taxi")
    state = await until(app, n, PAID)
    assert state.decisions[0].role == "automatic"
    assert state.payment_number


async def test_manager_approval_and_double_decision(app):
    app.payroll.fail_after_paying = 0
    n = number()
    state = await app.submit_claim(n, "alice", "bob", "500.01", "laptop")
    assert (state.status, state.awaiting_role) == (AWAITING_MANAGER, "manager")
    results = await asyncio.gather(
        app.decide_as_manager(n, "bob", True, "fine"),
        app.decide_as_manager(n, "bob", False, "no"),
    )
    assert sorted(r.accepted for r in results) == [False, True]
    state = await app.get_claim(n)
    assert len(state.decisions) == 1
    assert state.decisions[0].role == "manager"
    if state.decisions[0].approved:
        await until(app, n, PAID)
    else:
        assert state.status == REJECTED


async def test_wrong_person_is_not_accepted(app):
    n = number()
    await app.submit_claim(n, "alice", "bob", "900", "x")
    assert not (await app.decide_as_manager(n, "mallory", True)).accepted
    assert not (await app.decide_as_finance_director(n, "finance-director", True)).accepted


async def test_escalation_after_deadline_then_only_director_counts(app):
    app.payroll.fail_after_paying = 0
    n = number()
    await app.submit_claim(n, "alice", "bob", "1000", "trip")
    for _ in range(50):  # the Timer exists once the waiting Step's wait has committed
        try:
            await app.client.skip_timer(
                f"expense-claim-{n}", StepExecutionId(AwaitManagerDecision.__name__),
                TimerId(condition_index=0),
            )
            break
        except DexServiceError:
            await asyncio.sleep(0.1)
    else:
        raise AssertionError("manager Timer never became pending")
    state = await until(app, n, AWAITING_FINANCE_DIRECTOR)
    assert state.awaiting_role == "finance_director"
    late = await app.decide_as_manager(n, "bob", True)
    assert not late.accepted
    assert (await app.decide_as_finance_director(n, "finance-director", True, "ok")).accepted
    state = await until(app, n, PAID)
    assert [d.role for d in state.decisions] == ["finance_director"]


async def test_payroll_timeouts_pay_once_with_same_reference(app):
    app.payroll.fail_after_paying = 2
    n = number()
    await app.submit_claim(n, "alice", "bob", "10", "coffee")
    state = await until(app, n, PAID, timeout=120)
    ref = f"expense-claim-{n}"
    assert app.payroll.calls.count(ref) == 3
    assert state.payment_number == app.payroll.paid[ref]
    assert len(app.payroll.paid) >= 1
