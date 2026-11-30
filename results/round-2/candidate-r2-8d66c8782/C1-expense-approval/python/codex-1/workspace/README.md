# Expense claims with Dex

One `ExpenseClaimFlow` owns each claim. The claim number is globally unique and is hashed into a stable Flow ID; the complete request is hashed into the start request ID, and reuse of a Flow ID is disallowed. Amounts are positive integer US cents. The Flow computes the initial status. Claims up to 50,000 cents go to payroll; larger claims wait three days for the manager, then indefinitely for the finance director.

The decision RPC and manager timer transition lock the same state Attribute. The RPC checks the current role and actor, atomically records the decision, and publishes a wake-up message. Consequently a competing decision receives `accepted=False`, including a manager decision after the escalation commits. A lock conflict is retried by the controller. The Attribute contains the claim, current status, decision source and comment, and payment number; it remains readable after completion. Status can be temporarily absent while the first Step starts. Decision source is `automatic`, `manager`, or `finance_director`.

Payroll runs in a separate Step. It calls the fixed `payroll_pay` function with `expense-<claim number>` on every attempt, including after a timeout or Worker restart. The real payroll replacement must durably deduplicate that reference and return the original payment number on repeated requests, including when a prior response was lost. Each call has a ten-second timeout; temporary connection failures and timeouts are retried with heartbeats, and the Step itself has a retry policy. The stub returns a deterministic number and does not simulate or prove a real service's deduplication or outage behavior. No real services are called.

## Run

Install Python 3.11 or later and `pip install -r requirements.txt`. Start a compatible Dex server (for example `dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions`), and use the controller in an async application. Keep it open to run the Worker:

```python
from controller import Controller
from expense import Claim, Decision

controller = await Controller("127.0.0.1:8801").open()
try:
    flow_id = await controller.start(Claim(
        "claim-123", "employee-1", "manager-1", "director-1", 75000, "Flight"))
    # Wait until state().status is awaiting_manager before asking for a decision.
    result = await controller.decide("claim-123", Decision(
        "manager-1", "manager", True, "Approved"))
    state = await controller.state("claim-123")
finally:
    await controller.close()
```

Use `Decision(actor, "manager" | "finance_director", approve, comment)` for either action. `result.accepted` reports whether it counted. `state` reads committed Dex state, not a local cache; `None` means initialization has not yet committed. A read of an unknown claim raises Dex's `FlowNotFoundError`. An accepted decision may be followed by an `approved` state while payroll is still retrying; `paid` includes `payment_number`.

The controller is an in-process example, not an authentication boundary. A real trusted boundary must authenticate callers, derive `actor` and the finance director from trusted records, and authorize claim submission and reads; callers must not be allowed to assert arbitrary identities. The employee and manager fields are treated as trusted submitted facts here. Protect the Dex server as well. There is no UI or connector: the only external integration requested is the fixed payroll function.

To regenerate the graph, run `dexcli visualize expense.py --schema-version 2.0 --json --out definitions/expense` with Python 3.11+ first on `PATH`. The generated FDG is for Dex Web. Run IDs and state in a local dev server are development data, not production storage.
