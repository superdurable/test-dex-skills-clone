# Expense claims

One `ExpenseClaim` Flow owns each claim. The claim number is hashed into a stable Flow ID; reuse is disallowed. The initialization Step records either automatic approval (up to 50,000 cents) or a manager wait. A durable three-day Timer and the decision Channel share one waiting Step. Once escalation commits, only the director can decide. Both the escalation Step and the decision RPC take the claim-state lock. The RPC commits the decision and its wake-up message together, so concurrent decisions cannot both be accepted. The loser receives `accepted: false`; a lock conflict is retried by the controller.

Approved claims enter a separate payment Step. Its reference is the Flow ID, stable across attempts and Worker restarts. The payment function must enforce the stated payroll idempotency contract and return the original payment number for repeated references. Calls have a 30-second timeout; timeouts and connection failures are retried with heartbeats, including throughout an hours-long outage. A successfully returned payment number and the paid status are committed together. The provided payroll and directory functions are fixed-result substitutes, not real integrations.

The claim state is a typed Dex Attribute and remains readable after completion while the Dex run is retained. `approved` means payment is outstanding; `paid` includes its payment number. The Flow retains the original decision source and optional comment. Amounts use integer US cents to avoid rounding errors. There are no SubFlows or external state stores.

## Run locally

Requires Python 3.12+, `uv`, and `dexcli`. The SDK is pinned in `pyproject.toml` and `uv.lock`.

```sh
uv sync
mkdir -p definitions
dexcli visualize expense_flow.py --python .venv/bin/python --schema-version 2.0 --json --out definitions/expense
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions --zd-data-dir .dex-data
```

In another terminal run `.venv/bin/python controller.py worker`. In a third, for example:

```sh
.venv/bin/python controller.py start claim-123 alice alice-manager 72500 'Conference travel'
.venv/bin/python controller.py state claim-123
.venv/bin/python controller.py approve claim-123 manager alice-manager --comment 'Approved'
.venv/bin/python controller.py state claim-123
```

Use `reject` in place of `approve`, or after escalation use `finance_director finance-director`. The fixed director identity comes from `finance_director()` in `expense_flow.py`. Start retries with identical claim facts use the same request ID. A different claim with an already-used number produces a Dex conflict. A decision attempted during initialization returns a rejection and may be retried after state becomes available. The CLI reports an uncertain or closed Flow separately; if the call itself times out or loses its response, read the durable state to reconcile rather than assuming the decision failed.

This controller is a local demonstration boundary: its actor argument is caller supplied and is not authentication. A real entry point must authenticate the caller, derive the actor from that identity, authorize state access for the employee, manager and director, and restrict direct Dex access. The stubs must be replaced with bounded, authenticated service calls; the real payroll provider must preserve its idempotency reference and original result across retries for the full claim lifetime. An outage or crash can leave a claim approved while payment remains unresolved. An unexpected payroll error or exhausted Dex Step retries needs operator investigation; it must not be represented as a confirmed payment.
