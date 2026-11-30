"""Run against a real dexcli dev + the provided services:  python scenarios.py"""
import json, os, time, uuid, httpx
from adoption.app import start_runtime
from adoption.controller import Controller
from adoption import visit_service

rt = start_runtime()
c = Controller(rt)
u = uuid.uuid4().hex[:6]
base = os.environ["DEX_TEST_SERVICES_URL"]

def show(n, extra=""): print(n, json.dumps(c.get_state(n)), extra, flush=True)

# 1 pass -> approve
n1 = f"A1-{u}"; c.start_application(n1, "ann", "rex")
print("1", c.wait_for_status(n1, ("awaiting_decision",), 180)["status"])
print("1 decide", c.decide(n1, True, "carol")); time.sleep(2); show(n1)
print("1 withdraw after decision ->", c.withdraw(n1))

# 2 failed visit -> declined
n2 = f"A2-{u}"
httpx.post(f"{base}/_control/faults", json={"service":"visits","endpoint":"book_visit","mode":"visit_fails","count":1,"match":{"visit_number":f"visit-{n2}"}})
c.start_application(n2, "bob", "tom")
show(n2, c.wait_for_status(n2, ("declined",), 180)["status"])

# 3 withdraw while visit going (long visit? the visit may finish fast; withdraw immediately)
n3 = f"A3-{u}"; c.start_application(n3, "cy", "kit")
print("3 withdraw ->", c.withdraw(n3)); time.sleep(3); show(n3, visit_service.status(f"visit-{n3}"))
print("3 again ->", c.withdraw(n3))

# 4 withdraw while awaiting decision
n4 = f"A4-{u}"; c.start_application(n4, "di", "fox")
c.wait_for_status(n4, ("awaiting_decision",), 180)
print("4 withdraw ->", c.withdraw(n4)); time.sleep(2); show(n4); print("4 decide ->", c.decide(n4, True))
print(c.get_visit(f"visit-{n1}"))
rt.close()
