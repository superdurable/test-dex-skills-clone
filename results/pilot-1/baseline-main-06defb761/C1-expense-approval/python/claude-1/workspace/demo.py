"""Walk through the claim scenarios against a running `dexcli dev` Server.

usage: python demo.py SERVER_ADDRESS
"""
import asyncio
import sys
from datetime import timedelta
from uuid import uuid4

from expense_claims.app import running_application
from expense_claims.controller import ClaimController, dollars_to_cents
from expense_claims.models import ClaimRequest

WAIT = timedelta(seconds=30)


def new_claim(amount: str, manager: str = "maria") -> ClaimRequest:
    return ClaimRequest(f"C-{uuid4().hex[:8]}", "ed", manager, dollars_to_cents(amount), "Team lunch")


async def show(c: ClaimController, label: str, claim: ClaimRequest) -> None:
    print(f"{label}: {await c.get_claim(claim.claim_number)}")


async def wait_status(c: ClaimController, claim: ClaimRequest, status: str) -> None:
    for _ in range(100):
        if (await c.get_claim(claim.claim_number)).status == status:
            return
        await asyncio.sleep(0.2)
    raise TimeoutError(status)


async def main(address: str) -> None:
    calls: list[str] = []

    def payroll(reference: str, employee: str, amount_cents: int) -> str:
        calls.append(reference)
        return "PAY-0001"

    async with running_application(address, payroll, escalation_after=timedelta(seconds=4)) as c:
        small = new_claim("120.00")
        await c.submit_claim(small)
        await wait_status(c, small, "paid")
        await show(c, "auto-approved small claim", small)

        big = new_claim("900.00")
        await c.submit_claim(big)
        await c.submit_claim(big)  # a repeated submit is the same claim
        await show(c, "large claim submitted", big)
        print("wrong person:", await c.manager_decides(big.claim_number, "mallory", True))
        results = await asyncio.gather(
            c.manager_decides(big.claim_number, "maria", True, "ok"),
            c.manager_decides(big.claim_number, "maria", False, "no"),
        )
        print("simultaneous decisions:", [(r.accepted, r.reason) for r in results])
        await wait_status(c, big, "paid")
        await show(c, "manager approved", big)

        slow = new_claim("750.00")
        await c.submit_claim(slow)
        await wait_status(c, slow, "awaiting_finance_director")  # manager silent past deadline
        await show(c, "escalated", slow)
        print("late manager:", await c.manager_decides(slow.claim_number, "maria", True))
        print("director:", (await c.finance_director_decides(slow.claim_number, False, "over budget")).accepted)
        await c.wait_until_closed(slow.claim_number, WAIT)
        await show(c, "director rejected", slow)

        print("payroll calls:", calls)


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1]))
