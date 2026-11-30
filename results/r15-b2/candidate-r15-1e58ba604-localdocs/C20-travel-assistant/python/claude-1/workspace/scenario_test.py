"""End-to-end scenario against a running dexcli dev + Worker + the provided services."""
import json, os, time, urllib.request, uuid
from controller import Controller

SVC = os.environ["DEX_TEST_SERVICES_URL"]
c = Controller()
emp = "t" + uuid.uuid4().hex[:6]
c.start(emp)

def wait(pred, t=30, what=""):
    end = time.time() + t
    while time.time() < end:
        s = c.state(emp)
        if pred(s): return s
        time.sleep(0.3)
    raise SystemExit(f"TIMEOUT {what}: {json.dumps(c.state(emp), indent=1)[:1500]}")

def post(path, body):
    req = urllib.request.Request(SVC + path, json.dumps(body).encode(), {"content-type": "application/json"}, method="POST")
    return urllib.request.urlopen(req).read()

# 1. read tool, no approval
c.send(emp, "search flights SFO to JFK")
s = wait(lambda s: s["phase"] == "idle" and s["message_count"] >= 4, what="search")
print("search ok", [m["role"] for m in s["recent_messages"]])

# 2. booking with timeout_after_apply, approval, queued messages while waiting, reload view
post("/_control/faults", {"service": "booking", "endpoint": "book_flight", "mode": "timeout_after_apply", "count": 1})
c.send(emp, "please book DX100")
s = wait(lambda s: s["pending_approval"], what="approval")
call = s["pending_approval"]["id"]
c.send(emp, "what is the policy?"); c.send(emp, "second queued")
time.sleep(0.5)
s = c.state(emp)
assert [q["text"] for q in s["queued_messages"]] == ["what is the policy?", "second queued"], s["queued_messages"]
c.set_model(emp, "careful")
assert c.approve(emp, call)["ok"]
assert c.approve(emp, call)["ok"]  # repeat is harmless
s = wait(lambda s: s["phase"] == "idle" and not s["queued_messages"] and s["message_count"] >= 10, 60, "queue drain")
tools = [m for m in s["recent_messages"] if m["role"] == "tool" and "BK-" in m["content"]]
assert len(tools) == 1, tools
print("booking result:", tools[0]["content"][:120])
h = c.history(emp, size=100)
print("order:", [m["content"][:25] for m in reversed(h["messages"]) if m["role"] == "user"])

# 3. stop during a booking that is waiting for approval, then stop during nothing
c.send(emp, "book DX200"); s = wait(lambda s: s["pending_approval"], what="approval2")
print("stop:", c.stop(emp)); s = wait(lambda s: s["phase"] == "idle", what="stopped")
assert not s["pending_approval"]
print("approve after stop:", c.approve(emp, s["recent_messages"][-2]["tool_call_id"] if s["recent_messages"][-2].get("tool_call_id") else "x"))

# 4. stop with a booking in flight: result kept
post("/_control/faults", {"service": "booking", "endpoint": "book_flight", "mode": "timeout_after_apply", "count": 2})
c.send(emp, "book DX300"); s = wait(lambda s: s["pending_approval"], what="approval3")
c.approve(emp, s["pending_approval"]["id"]); time.sleep(0.3)
print("stop in flight:", c.stop(emp))
s = wait(lambda s: s["phase"] == "idle", 60, "inflight stop")
print([ (m["role"], m["content"][:60]) for m in s["recent_messages"][-3:]])

# 5. summarization: many messages
for i in range(35): c.send(emp, f"hello {i}")
s = wait(lambda s: s["phase"] == "idle" and not s["queued_messages"] and s["message_count"] > 90, 120, "bulk")
print("summary:", repr(s["summary"]), "count", s["message_count"])
page = c.history(emp, size=50); p2 = c.history(emp, page["next_before"], 50)
print("pages", len(page["messages"]), page["messages"][0]["seq"], p2["messages"][0]["seq"], p2["next_before"])
print("ALL OK")
