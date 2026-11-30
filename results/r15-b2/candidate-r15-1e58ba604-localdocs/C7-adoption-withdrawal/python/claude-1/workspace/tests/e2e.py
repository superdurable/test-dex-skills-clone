"""End-to-end check against a running dexcli dev (DEX_SERVER_ADDRESS) and the provided services."""
import json, os, sys, threading, time, urllib.request, uuid
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from adoption.composition import Application
from controller import AdoptionController

BASE = os.environ["DEX_TEST_SERVICES_URL"]


def http(method, path, body=None):
    req = urllib.request.Request(BASE + path, method=method, data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Content-Type": "application/json"})
    return json.loads(urllib.request.urlopen(req, timeout=10).read())


def wait_for(cond, what, timeout=120):
    end = time.time() + timeout
    while time.time() < end:
        v = cond()
        if v:
            return v
        time.sleep(0.5)
    raise AssertionError("timeout: " + what)


app = Application(cache_dir=".dex-blob-cache-test")
worker = app.make_worker()
t = threading.Thread(target=worker.start); t.start()
worker.wait_pull_registered(timeout=30)
c = AdoptionController(app)
tag = uuid.uuid4().hex[:6]
def start_until_awaiting(prefix, applicant, animal):
    """The visit service decides pass/fail itself; find an application whose visit passes."""
    for i in range(8):
        a = f"{prefix}{i}-{tag}"; c.start_application(a, applicant, animal)
        s = wait_for(lambda: (x := c.get_state(a))["status"] != "visit_pending" and x, "visit result")
        if s["status"] == "awaiting_decision":
            return a
    raise AssertionError("no passing visit")


try:
    # 1. pass -> approve
    a = start_until_awaiting("A1", "Ann", "Rex"); s = c.get_state(a)
    print("1 awaiting", s["visit_number"], s["visit_status"], s["visit_result"])
    assert c.decide(a, True).applied
    s = wait_for(lambda: (x := c.get_state(a))["flow_status"] == "completed" and x, "closed")
    assert s["status"] == "approved", s
    assert not c.withdraw(a).applied and c.get_state(a)["status"] == "approved"
    print("1 ok", s)

    # 2. failed visit declines
    http("POST", "/_control/faults", {"service": "visits", "endpoint": "book_visit", "mode": "visit_fails", "count": 1,
                                       "match": {"visit_number": f"HV-A2-{tag}"}})
    a = f"A2-{tag}"; c.start_application(a, "Bo", "Tom")
    s = wait_for(lambda: (x := c.get_state(a))["status"] == "declined" and x, "declined")
    print("2 ok", s)

    # 3. withdraw while visit going
    a = f"A3-{tag}"; c.start_application(a, "Cy", "Fido")
    wait_for(lambda: c.get_state(a)["visit_run_id"], "visit started")
    r = c.withdraw(a); print("3 withdraw", r)
    s = wait_for(lambda: (x := c.get_state(a))["flow_status"] == "completed" and x, "closed")
    assert s["status"] == "withdrawn" and s["stopped_visit_number"] == f"HV-{a}", s
    print("3 ok", s, http("GET", f"/visits/home-visits/HV-{a}"))

    # 4. withdraw while awaiting decision; later decision changes nothing
    a = start_until_awaiting("A4", "Di", "Kit")
    assert c.withdraw(a).applied
    assert not c.decide(a, True).applied
    s = wait_for(lambda: (x := c.get_state(a))["flow_status"] == "completed" and x, "closed")
    assert s["status"] == "withdrawn", s
    print("4 ok", s)

    # 5. decline by counselor
    a = start_until_awaiting("A5", "Ed", "Bud")
    assert c.decide(a, False, "not suitable").applied
    s = wait_for(lambda: (x := c.get_state(a))["flow_status"] == "completed" and x, "closed")
    assert s["status"] == "declined", s
    print("5 ok")

    # 6. partner-started visit, stopped by number; restart after cancel books again
    v = f"P-{tag}"; c.start_home_visit(v, request_id=f"p-{tag}")
    time.sleep(0.3)
    print("6 stop ->", c.stop_home_visit(v))
    wait_for(lambda: c.get_home_visit(v)["flow_status"] == "completed", "visit closed")
    try: svc = http("GET", f"/visits/home-visits/{v}")
    except Exception as e: svc = str(e)
    print("6 ok", c.get_home_visit(v), svc)
    c.start_home_visit(v)
    wait_for(lambda: c.get_home_visit(v)["result"] in ("pass", "fail"), "rebooked visit result")
    print("6 rebook ok", c.get_home_visit(v))
    print("ALL OK")
finally:
    worker.close(); t.join(); app.close()
