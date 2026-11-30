import json, os, time, urllib.request, uuid
from dex import StepExecutionId, TimerId
from visa.app import start_runtime
from visa.controller import VisaController
U=os.environ["DEX_TEST_SERVICES_URL"]
def fault(**kw):
    urllib.request.urlopen(urllib.request.Request(U+"/_control/faults", data=json.dumps(kw).encode(),headers={"Content-Type":"application/json"}, method="POST")).read()
def until(c,a,p,t=60):
    e=time.time()+t
    while time.time()<e:
        s=c.get_state(a)
        if p(s): return s
        time.sleep(1)
    raise SystemExit(f"timeout {c.get_state(a)}")
rt=start_runtime(); c=VisaController(rt.client)
try:
    fault(service="portal",endpoint="check_status",mode="check_still_in_review",for_="1h") if False else fault(service="portal",endpoint="check_status",mode="check_still_in_review",**{"for":"1h"})
    a="E-"+uuid.uuid4().hex[:6]; c.start_application(a,"Eve")
    until(c,a,lambda s:s.check_status=="in review")
    rt.client.skip_timer(a, StepExecutionId("OverdueWatch",1), TimerId(condition_index=0))
    print("overdue", until(c,a,lambda s:s.status=="check overdue"))
    a="F-"+uuid.uuid4().hex[:6]; c.start_application(a,"Fay")
    until(c,a,lambda s:s.check_status=="in review")
    print(rt.client.describe_flow(a).status)
    try:
        rt.client.skip_timer(a, StepExecutionId("CheckSecurity",2), TimerId(condition_index=0))
    except Exception as e: print("skip",e)
finally: rt.close()
