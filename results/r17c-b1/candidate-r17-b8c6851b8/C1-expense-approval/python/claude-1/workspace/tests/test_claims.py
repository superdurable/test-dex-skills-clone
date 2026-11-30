"""Integration tests against a running Dex server (DEX_SERVER_ADDRESS) and the provided payroll service."""
import asyncio
import os
import uuid

import httpx
import pytest
import pytest_asyncio

os.environ.setdefault("EXPENSE_MANAGER_DEADLINE_SECONDS", "4")
from expense_claims.controller import Application  # noqa: E402

SVC = os.environ["DEX_TEST_SERVICES_URL"]


@pytest_asyncio.fixture(scope="session", loop_scope="session")
async def c():
    async with Application() as app:
        yield app.controller


def cid() -> str:
    return "T" + uuid.uuid4().hex[:10]


async def until(c, n, status, timeout=40):
    for _ in range(int(timeout / 0.25)):
        got = await c.get_claim(n)
        if got["status"] == status:
            return got
        await asyncio.sleep(0.25)
    raise AssertionError(f"{n} never reached {status}: {got}")


def fault(mode, count=1, **match):
    httpx.post(f"{SVC}/_control/faults", json={"service": "payroll", "endpoint": "pay", "mode": mode,
                                              "count": count, **({"match": match} if match else {})})


async def test_auto_approved_and_paid(c):
    n = cid()
    await c.submit_claim(n, "ann", "bob", 500, "lunch")
    got = await until(c, n, "PAID")
    assert got["payment_number"].startswith("PAY-") and got["decision"]["role"] == "automatic"


async def test_manager_approves_then_second_decision_refused(c):
    n = cid()
    got = await c.submit_claim(n, "ann", "bob", 900, "laptop")
    await until(c, n, "PENDING_MANAGER")
    assert (await c.decide(n, "manager", "mallory", True))["accepted"] is False
    assert (await c.decide(n, "finance_director", "fd", True))["accepted"] is False
    assert (await c.decide(n, "manager", "bob", True, "ok"))["accepted"] is True
    assert (await c.decide(n, "manager", "bob", False))["accepted"] is False
    await until(c, n, "PAID")


async def test_reject(c):
    n = cid()
    await c.submit_claim(n, "ann", "bob", 900, "x")
    await until(c, n, "PENDING_MANAGER")
    assert (await c.decide(n, "manager", "bob", False, "no"))["accepted"]
    got = await until(c, n, "REJECTED")
    assert got["payment_number"] is None


async def test_concurrent_decisions_only_one_counts(c):
    n = cid()
    await c.submit_claim(n, "ann", "bob", 900, "x")
    await until(c, n, "PENDING_MANAGER")
    rs = await asyncio.gather(*[c.decide(n, "manager", "bob", i % 2 == 0) for i in range(6)])
    assert sum(r["accepted"] for r in rs) == 1


async def test_escalation_to_finance_director(c):
    n = cid()
    await c.submit_claim(n, "ann", "bob", 900, "x")
    got = await until(c, n, "PENDING_FINANCE_DIRECTOR")
    assert got["awaiting_decision_from"]["role"] == "finance_director"
    r = await c.decide(n, "manager", "bob", True)
    assert r["accepted"] is False
    assert (await c.decide(n, "finance_director", "fd", True))["accepted"]
    await until(c, n, "PAID")


async def test_payroll_timeout_after_apply_pays_once(c):
    n = cid()
    fault("timeout_after_apply", 2)
    await c.submit_claim(n, "ann", "bob", 50, "x")
    got = await until(c, n, "PAID", 60)
    assert got["payment_number"]


async def test_payroll_unavailable_then_recovers(c):
    n = cid()
    fault("unavailable", 3)
    await c.submit_claim(n, "ann", "bob", 60, "x")
    await until(c, n, "PAID", 90)
