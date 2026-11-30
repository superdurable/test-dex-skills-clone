"""Payroll resilience, against a running `dexcli dev` (set DEX_SERVER, default 127.0.0.1:8801)."""

import os
import uuid
from datetime import timedelta

import pytest_asyncio

from expense_claims.controller import Application
from expense_claims.flow import ClaimRequest
from expense_claims.services import PayrollReceipt, PayrollService

SERVER = os.environ.get("DEX_SERVER", "127.0.0.1:8801")


class FlakyPayroll(PayrollService):
    """Pays on every call but the first two raise a timeout (as if the answer was lost)."""

    def __init__(self) -> None:
        self.calls: list[str] = []
        self.payments: set[str] = set()

    def reimburse(self, reference: str, employee: str, amount_cents: int) -> PayrollReceipt:
        self.calls.append(reference)
        self.payments.add(reference)  # idempotent by reference, like the real service
        if len(self.calls) <= 2:
            raise TimeoutError("payroll timed out")
        return PayrollReceipt(f"PAY-{reference}")


@pytest_asyncio.fixture(scope="session", loop_scope="session")
async def app():
    payroll = FlakyPayroll()
    application = Application(SERVER, payroll, cache_dir=f".dex-blob-cache-test-{uuid.uuid4().hex[:6]}")
    await application.start()
    application.payroll = payroll
    yield application
    await application.close()


async def test_timeout_after_paying_is_one_payment(app):
    c = app.controller
    number = f"T-{uuid.uuid4().hex[:8]}"
    await c.submit_claim(ClaimRequest(number, "ada", "grace", 50_00, "Lunch"))
    await c.wait_for_status(number, "paid", timeout=timedelta(seconds=60))
    view = await c.get_claim(number)
    assert view.status == "paid"
    assert view.payment_number == f"PAY-expense-claim-{number}"
    assert len(app.payroll.calls) >= 3  # timeouts were retried
    assert set(app.payroll.calls) == {f"expense-claim-{number}"}  # always the same reference
