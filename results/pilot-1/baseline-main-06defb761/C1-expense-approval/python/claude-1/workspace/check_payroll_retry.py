"""Payroll times out after paying, then is down: the claim is still paid exactly once.

usage: python check_payroll_retry.py SERVER_ADDRESS
"""
import asyncio
import sys

from demo import new_claim, wait_status
from expense_claims.app import running_application


async def main(address: str) -> None:
    paid: dict[str, str] = {}  # the payroll service dedups on reference
    attempts: list[str] = []

    def payroll(reference: str, employee: str, amount_cents: int) -> str:
        attempts.append(reference)
        paid.setdefault(reference, f"PAY-{len(paid) + 1:04d}")
        if len(attempts) == 1:
            raise TimeoutError("paid, but the response was lost")
        if len(attempts) == 2:
            raise ConnectionError("payroll down")
        return paid[reference]

    async with running_application(address, payroll) as c:
        claim = new_claim("100.00")
        await c.submit_claim(claim)
        await wait_status(c, claim, "paid")
        view = await c.get_claim(claim.claim_number)
        print(len(attempts), "attempts;", len(paid), "payment;", view.payment_number)
        assert len(attempts) == 3 and len(paid) == 1 and view.payment_number == "PAY-0001"


asyncio.run(main(sys.argv[1]))
