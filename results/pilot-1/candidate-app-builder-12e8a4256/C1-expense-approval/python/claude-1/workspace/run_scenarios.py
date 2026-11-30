"""Drives the controller through every user action against a running Dex Server.

    python run_scenarios.py 127.0.0.1:8801
"""

import sys
import time
import uuid
from datetime import timedelta
from decimal import Decimal
from concurrent.futures import ThreadPoolExecutor

from expense_claims.controller import ExpenseClaimController
from expense_claims.expense_claim_flow import ExpenseClaimFlow
from expense_claims.payroll_service import PayrollUnavailableError, pay_employee

address = sys.argv[1] if len(sys.argv) > 1 else "127.0.0.1:8801"
run = uuid.uuid4().hex[:6]
calls: list[str] = []


def flaky_payroll(reference, employee, amount_cents):
    """First call 'pays' then times out; second is down; third succeeds. Same reference always."""
    calls.append(reference)
    payment = pay_employee(reference, employee, amount_cents)
    if calls.count(reference) == 1:
        raise TimeoutError("payroll timed out after paying")
    if calls.count(reference) == 2:
        raise PayrollUnavailableError("payroll down")
    return payment


def wait_for(controller, claim, predicate, seconds=60):
    end = time.time() + seconds
    while time.time() < end:
        status = controller.get_claim_status(claim)
        if predicate(status):
            return status
        time.sleep(0.5)
    raise AssertionError(f"timeout; last status {status}")


flow = ExpenseClaimFlow(pay=flaky_payroll, manager_deadline=timedelta(seconds=4))
c = ExpenseClaimController(address, flow, cache_dir=f"/tmp/expense-blob-{run}")
c.start()
try:
    # 1. <= 500 USD: auto-approved, paid exactly once despite timeout + outage
    claim = f"EXP-{run}-1"
    s = c.submit_claim(claim, "alice", "bob", Decimal("500.00"), "taxi")
    assert s.decision.source == "automatic", s
    s = wait_for(c, claim, lambda x: x.state == "PAID")
    assert s.payment_number == f"PAY-{claim}" and calls.count(claim) == 3, (s, calls)
    print("1 auto-approved and paid once (3 payroll attempts, same reference):", s.payment_number)

    # 2. manager approves, concurrent double decision: exactly one counts
    claim = f"EXP-{run}-2"
    s = c.submit_claim(claim, "alice", "bob", Decimal("500.01"), "hotel")
    assert s.state == "PENDING_MANAGER_DECISION" and s.awaiting_person == "bob", s
    with ThreadPoolExecutor(2) as pool:
        r = list(pool.map(lambda ap: c.manager_decide(claim, "bob", ap, "x"), [True, False]))
    assert sorted(x.accepted for x in r) == [False, True], r
    print("2 concurrent manager decisions:", r)
    s = wait_for(c, claim, lambda x: x.state in ("PAID", "REJECTED"))
    print("  final:", s.state, s.decision, s.payment_number)

    # 3. non-manager is refused
    claim = f"EXP-{run}-3"
    c.submit_claim(claim, "alice", "bob", Decimal("900"), "flights")
    r = c.manager_decide(claim, "mallory", True)
    assert not r.accepted, r
    print("3 wrong person:", r.reason)

    # 4. timeout -> finance director; manager late decision refused; director rejects
    s = wait_for(c, claim, lambda x: x.awaiting_decision_from == "finance_director")
    late = c.manager_decide(claim, "bob", True)
    assert not late.accepted and late.reason == "ESCALATED_TO_FINANCE_DIRECTOR", late
    r = c.finance_director_decide(claim, "dana", False, "too high")
    assert r.accepted, r
    s = c.get_claim_status(claim)
    assert s.state == "REJECTED" and s.decision.source == "finance_director", s
    again = c.finance_director_decide(claim, "dana", True)
    assert not again.accepted, again
    print("4 escalated, manager late refused, director rejected; second decision refused:", again.reason)

    # 5. escalated then finance director approves -> paid
    claim = f"EXP-{run}-5"
    c.submit_claim(claim, "alice", "bob", Decimal("1200"), "conference")
    wait_for(c, claim, lambda x: x.awaiting_decision_from == "finance_director")
    assert c.finance_director_decide(claim, "dana", True).accepted
    s = wait_for(c, claim, lambda x: x.state == "PAID")
    print("5 director approved and paid:", s.payment_number)
    print("ALL OK")
finally:
    c.close()
