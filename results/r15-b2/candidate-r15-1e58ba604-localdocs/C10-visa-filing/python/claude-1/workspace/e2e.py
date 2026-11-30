import json, os, time, urllib.request, uuid
from visa.app import start_runtime
from visa.controller import VisaController

U = os.environ["DEX_TEST_SERVICES_URL"]
def fault(**kw):
    urllib.request.urlopen(urllib.request.Request(U+"/_control/faults", data=json.dumps(kw).encode(),
        headers={"Content-Type":"application/json"}, method="POST")).read()

def until(c, a, pred, t=90):
    end=time.time()+t
    while time.time()<end:
        s=c.get_state(a)
        if pred(s): return s
        time.sleep(1)
    raise SystemExit(f"timeout {c.get_state(a)}")

rt=start_runtime(); c=VisaController(rt.client)
try:
    a="A-"+uuid.uuid4().hex[:6]; c.start_application(a,"Ann",["passport"])
    print("happy", until(c,a,lambda s:s.status in("awaiting pickup slot",)))
    print(c.choose_pickup_slot(a,"2026-12-01 10:00"), c.choose_pickup_slot(a,"x"))
    print(until(c,a,lambda s:s.status=="completed"))

    fault(service="portal",endpoint="check_status",mode="check_refused",count=1)
    a="B-"+uuid.uuid4().hex[:6]; c.start_application(a,"Bob")
    print("refused", until(c,a,lambda s:s.status=="refused"))

    fault(service="portal",endpoint="submit_application",mode="refused",count=5)
    a="C-"+uuid.uuid4().hex[:6]; c.start_application(a,"Cy")
    print("subfail", until(c,a,lambda s:s.status=="submission failed",120))
    fault(service="portal",endpoint="submit_application",mode="refused",count=2)
    a="D-"+uuid.uuid4().hex[:6]; c.start_application(a,"Di")
    print("retry-ok", until(c,a,lambda s:s.status!="submitting"))
    s=c.get_state(a); print(c.wait_for_change(a,s.version,60))
finally:
    rt.close()
