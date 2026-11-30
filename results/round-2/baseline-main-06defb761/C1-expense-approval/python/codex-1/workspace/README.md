# Expense claims with Dex

One `ExpenseClaim` Flow owns each claim. Amounts are integer US cents. Claims of at most 50,000 cents are approved automatically; others await their manager until the stored deadline, three days after submission. A durable Dex timer moves the claim to the finance director. Reads and decisions also apply the deadline if the timer worker is delayed. Status is `manager`, `finance_director`, `approved`, `rejected`, or `paid`. Decisions retain their source and comment, and paid claims include the payroll number.

The start step, escalation step, and decision RPC share the claim-state lock. A successful decision atomically records its result, cancels approval waits, and schedules payment or closure. Concurrent callers receive an accepted or rejected result; transient lock conflicts are retried with a bounded limit. Use a distinct request ID for each action, and retry ambiguous errors with the same ID and payload. Claim numbers cannot be reused. Submission request IDs must also be stable across retries, and their payloads must not change.

Payroll runs in its own synchronously durable step with a 30-second attempt timeout. Failed attempts back off for an hour, then a recovery step starts another retry window. Every attempt uses `expense-<claim number>` as its reference. The fixed `payroll_payment` returns a deterministic number and performs no real payment. A real adapter must make bounded calls and require payroll to deduplicate that reference, including after timeouts. Exactly-once payment depends on that payroll contract and retention of the reference. The Flow remains `approved` until payment is recorded. Retry history grows during a long outage and requires operational monitoring.

The controller is a minimal trusted service boundary, not an authentication system. It compares the supplied actor ID to the recorded manager or director; a real host must derive that ID from authentication and authorize reads and submission. The controller and workers need synchronized UTC clocks for deadline enforcement. Dex retains completed state only for the configured server retention period; configure retention for the required claim history. A retry after that period cannot recover a prior result. No UI or real external service is included.

## Run

Requires Python 3.10 or newer, a compatible Dex Server, and the released SDK:

```sh
python3 -m venv .venv
. .venv/bin/activate
pip install -r requirements.txt
dexcli dev -open=false
```

Run the following in a second terminal while the server is running. The worker must stay running to process claims, timers, and retries:

```python
import asyncio
from controller import Controller

async def main():
    app = Controller()
    await app.start()
    try:
        await app.submit_claim("claim-123", "employee-1", "manager-1", "director-1",
                               65000, "Conference travel", "submit-123")
        print(await app.get_claim("claim-123"))
        print(await app.decide("claim-123", "manager-1", "manager", True,
                               "decision-123", "Approved"))
        print(await app.get_claim("claim-123"))
    finally:
        await app.close()

asyncio.run(main())
```

`submit_claim` returns the stable Flow ID; it does not wait for payment. `decide` returns `DecisionResult`, where `accepted=False` means the decision did not count. An error after bounded lock retries or a network error is not a business rejection; retry the same request ID. `get_claim` reads one committed Dex Attribute; a nonexistent claim raises the SDK's `FlowNotFoundError`.

For integration checks, run a separate development server on port 18801 and then run `PYTHONPATH=. python tests/integration.py`. The test covers automatic payment, concurrent decisions, escalation and director rejection, and a simulated lost payroll response. The simulated timeout verifies reference reuse; it does not prove a real payroll service's deduplication. The escalation test initializes a past deadline to avoid waiting three days.
