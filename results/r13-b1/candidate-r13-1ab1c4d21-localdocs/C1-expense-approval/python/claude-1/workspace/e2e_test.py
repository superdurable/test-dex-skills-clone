"""End-to-end check against a running dexcli dev + worker + provided payroll service."""
import json, os, time, uuid, urllib.request
from concurrent.futures import ThreadPoolExecutor
from expense_claims.controller import ClaimController

U = os.environ["DEX_TEST_SERVICES_URL"]
def fault(mode, **kw):
    r = urllib.request.Request(U + "/_control/faults", method="POST", headers={"Content-Type": "application/json"},
        data=json.dumps({"service": "payroll", "endpoint": "pay", "mode": mode, **kw}).encode())
    urllib.request.urlopen(r).read()
def until(c, n, pred, t=90):
    end = time.time() + t
    while time.time() < end:
        s = c.get_claim(n)
        if pred(s): return s
        time.sleep(0.5)
    raise AssertionError(c.get_claim(n))
c = ClaimController(); x = uuid.uuid4().hex[:6]
# 1 auto-approved, payroll timeout after apply
fault("timeout_after_apply", count=1)
n = f"A-{x}"; c.submit_claim(n, "ann", "bob", 120, "taxi")
print(until(c, n, lambda s: s.status == "paid"))
# 2 manager approves; concurrent second decision
n = f"B-{x}"; c.submit_claim(n, "ann", "bob", 900, "laptop bag")
print(c.get_claim(n).status)
print(c.finance_director_decision(n, "dir", True))
with ThreadPoolExecutor(2) as ex:
    r = list(ex.map(lambda a: c.manager_decision(n, "bob", a, "x"), [True, False]))
print(r); assert sum(i.accepted for i in r) == 1
print(c.manager_decision(n, "bob", True))
print(until(c, n, lambda s: s.status in ("paid",)))
# 3 escalation, payroll down
fault("unavailable", count=3)
n = f"C-{x}"; c.submit_claim(n, "ann", "bob", 2000, "conference")
c.escalate_now(n)
print(until(c, n, lambda s: s.pending_with == "finance_director"))
print(c.manager_decision(n, "bob", True))
print(c.finance_director_decision(n, "dir", n.startswith("C") and False or True, "ok"))
print(until(c, n, lambda s: s.status == "rejected"))
print(c.finance_director_decision(n, "dir", True))
c.close()
