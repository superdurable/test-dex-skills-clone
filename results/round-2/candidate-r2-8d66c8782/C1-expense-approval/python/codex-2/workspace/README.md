# Expense claims with Dex

One `ExpenseClaimFlow` owns each claim and its current state. Amounts are integer USD cents. Up to and including 50,000 cents is automatically approved. Larger claims wait for a manager decision or a durable three-day timer; the timer is listed first if both conditions are ready together. Escalation then waits indefinitely for the finance director. The winning decision and its role, actor and optional comment are retained. The controller waits for the committed decision before reporting `accepted`; another decision returns `not accepted`. A caller whose wait expires gets `pending`, meaning the outcome is unknown, and can retry the same decision with the same request ID and payload.

An approved claim remains `approved` while payroll is unavailable. Payment calls use the stable claim Flow ID as their reference; timeouts and connection failures retry using that same reference. The Flow writes `paid` and the payment number only after payroll returns a number. The included payroll function always returns a fixed result; an actual payroll adapter must support the stated reference-based idempotency, return the same payment number on repeat calls, use bounded calls, and classify transient errors as `TimeoutError` or `ConnectionError`. This dependency is essential to exactly-once payment even after an ambiguous timeout or worker restart.

## Run

Python 3.10 or later and a compatible Dex server are required. The tested SDK is `dex-python-sdk==1.45.17`; the local test used dexcli 1.47.20 and server 0.1.37.

```sh
python3 -m venv .venv
.venv/bin/pip install .
dexcli dev --open=false --connectors-mcp=false
# In another terminal, use the Dex Server address printed by dexcli:
DEX_SERVER_ADDRESS=localhost:8801 .venv/bin/python controller.py
```

`controller.py` starts a Worker. A host application can construct `Controller(client, flow)` using the same registered `ExpenseClaimFlow` instance as its Client and Worker, then call:

```python
claim = Claim("EXP-123", "employee-1", "manager-1", "director-1", 75000, "Travel")
await controller.start_claim(claim)
state = await controller.get_claim("EXP-123")
result = await controller.decide(
    "EXP-123", Decision("unique-request-id", "manager-1", "manager", True, "Approved")
)
# For an escalated claim, use role "finance_director" and actor "director-1".
```

Import `Claim` and `Decision` from `expense_claim`, and `Controller` from `controller`. The state is initially `None` until registration commits; afterward its `status` is `awaiting_manager`, `awaiting_finance_director`, `approved`, `rejected`, or `paid`, with the complete claim, winning decision, and payment number. The status identifies whose decision is required; the corresponding person is in the claim. Read retained Attributes even after the Flow closes. Configure server retention to meet the organization's history requirements.

Claim numbers are unique and never reusable. Starting an identical claim again is idempotent; a different claim with the same number conflicts. Decision request IDs must be unique per logical action within the claim and reused only with the exact same payload. Actors are checked against the claim, but this minimal controller accepts actor IDs as trusted input: a real integration must derive them from authenticated identity, authorize claim creation and reads, and supply the correct manager and finance director from a trusted directory. A queued decision is not proof of acceptance; use the controller's returned outcome. A timeout or transport failure can leave an outcome unknown, so retry with the same identity.

To check the Flow graph:

```sh
dexcli visualize expense_claim.py --schema-version 2.0 --json --out /tmp/expense-graph --python .venv/bin/python
```

The current state is owned by Dex Attributes; Channels carry decisions, and the single waiting Step selects the winner. Payroll runs in a separate retryable Step. The three-day deadline is a durable Timer, not a worker sleep; test escalation by skipping `AwaitManager`'s timer through the Dex Client. The payroll retry interval is operational, not a business deadline. Do not change the Flow or Step names for already-running claims without a compatibility plan.
