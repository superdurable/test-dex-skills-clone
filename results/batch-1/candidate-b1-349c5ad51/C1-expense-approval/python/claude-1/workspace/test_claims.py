"""Integration test against a real Dex Server: DEX_ADDRESS=127.0.0.1:8811 pytest"""
import asyncio, os
from uuid import uuid4

import pytest, pytest_asyncio
from dex import StepExecutionId, TimerId

from expense_claims.controller import Application, ClaimController
from expense_claims.flow import MANAGER_TIMER_ID, ClaimRequest

ADDR = os.environ.get("DEX_ADDRESS", "127.0.0.1:8811")


@pytest_asyncio.fixture(scope="module", loop_scope="module")
async def app(tmp_path_factory):
    async with Application(ADDR, str(tmp_path_factory.mktemp("cache"))) as a:
        yield a


async def until(c: ClaimController, claim: str, state: str):
    for _ in range(100):
        v = await c.get_claim(claim)
        if v.state == state:
            return v
        await asyncio.sleep(0.3)
    raise AssertionError(f"{claim} stuck at {v}")


def new(app, usd, manager="mia"):
    n = uuid4().hex[:8]
    return n, ClaimRequest(n, "eve", manager, usd * 100, "taxi")


@pytest.mark.asyncio(loop_scope="module")
async def test_small_claim_auto_approved_and_paid(app):
    c = app.controller
    n, req = new(app, 500)
    await c.submit_claim(req)
    await c.submit_claim(req)  # repeated start is harmless
    v = await until(c, n, "PAID")
    assert v.payment_number == f"PAY-expense-claim-{n}"


@pytest.mark.asyncio(loop_scope="module")
async def test_manager_approves_and_second_decision_refused(app):
    c = app.controller
    n, req = new(app, 501)
    await c.submit_claim(req)
    assert (await until(c, n, "PENDING_MANAGER")).awaiting == "manager"
    r1, r2 = await asyncio.gather(
        c.manager_decides(n, "mia", True, "ok"), c.manager_decides(n, "mia", False, "no")
    )
    assert sorted([r1.accepted, r2.accepted]) == [False, True]
    winner = r1 if r1.accepted else r2
    assert (await until(c, n, "PAID" if winner.status == "APPROVED" else "REJECTED")).decided_by == "mia"


@pytest.mark.asyncio(loop_scope="module")
async def test_wrong_manager_refused_then_reject(app):
    c = app.controller
    n, req = new(app, 900)
    await c.submit_claim(req)
    await until(c, n, "PENDING_MANAGER")
    assert not (await c.manager_decides(n, "bob", True)).accepted
    assert not (await c.finance_director_decides(n, "dir", True)).accepted
    assert (await c.manager_decides(n, "mia", False, "too much")).accepted
    v = await until(c, n, "REJECTED")
    assert v.comment == "too much" and v.payment_number is None


@pytest.mark.asyncio(loop_scope="module")
async def test_escalation_to_finance_director(app):
    c = app.controller
    n, req = new(app, 2000)
    await c.submit_claim(req)
    await until(c, n, "PENDING_MANAGER")
    await app.client.skip_timer(
        f"expense-claim-{n}", StepExecutionId("AwaitManagerDecision"), TimerId(condition_id=MANAGER_TIMER_ID)
    )
    v = await until(c, n, "PENDING_FINANCE_DIRECTOR")
    assert v.awaiting == "finance_director"
    late = await c.manager_decides(n, "mia", True)
    assert not late.accepted
    assert (await c.finance_director_decides(n, "dir", True, "fine")).accepted
    v = await until(c, n, "PAID")
    assert v.decided_by_role == "finance_director"
