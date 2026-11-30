import json, os, time, urllib.request, uuid
from datetime import timedelta
import visa.flow as f
f.APPLICATION_DEADLINE = timedelta(seconds=25)
import visa.controller as vc
vc.APPLICATION_DEADLINE = f.APPLICATION_DEADLINE
from visa.app import start_runtime
U=os.environ["DEX_TEST_SERVICES_URL"]
urllib.request.urlopen(urllib.request.Request(U+"/_control/faults", data=json.dumps({"service":"portal","endpoint":"check_status","mode":"check_still_in_review","for":"1h"}).encode(),headers={"Content-Type":"application/json"}, method="POST")).read()
rt=start_runtime(); c=vc.VisaController(rt.client)
try:
    a="G-"+uuid.uuid4().hex[:6]; c.start_application(a,"Gus")
    for _ in range(50):
        s=c.get_state(a)
        if s.status=="expired": break
        time.sleep(1)
    print(s, rt.client.describe_flow(a).status)
finally: rt.close()
