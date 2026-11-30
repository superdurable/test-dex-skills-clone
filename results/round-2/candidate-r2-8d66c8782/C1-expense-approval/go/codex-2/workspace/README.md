# Expense claims

One `ExpenseClaimFlow` owns each claim, identified by `claim-<number>`. Amounts are positive integer US cents. The Flow records the claim, automatically approves up to 50,000 cents, and otherwise waits for the manager. Its 72-hour Dex Timer escalates to the fixed finance director `finance-director`. A decision includes its role, actor, result and optional comment. The controller is a local demonstration and trusts the caller-supplied actor: a real system must authenticate callers and bind the actor to the authenticated identity before invoking the RPC. The fixed director lookup and fixed payroll implementation are deliberate service replacements.

The decision RPC and escalation step share a state lock. The RPC commits the decision and signal together and returns `accepted`; concurrent lock conflicts are retried by the controller. Once a decision commits, all other decisions are rejected. A manager decision committed before the escalation step wins; once escalation commits, only the director can decide. If a caller loses a response or its request times out, it must read state to reconcile the outcome; a transport error is not a rejection. Decisions may be submitted after admission has initialized the claim. Read the state before deciding.

Payroll runs in a separate step with a ten-second per-call timeout and stable reference `expense/<flow ID>`. Retries are bounded per window and a recovery step starts another window after exhaustion, allowing outages longer than four hours. This provides one payment only when the real payroll service honors its documented persistent idempotency contract for that reference and returns the original payment number on repeat calls. The fixed function returns a deterministic payment number and does not perform a real payment. Dex stores the approved status during retries and the paid status and payment number after success. State remains readable after completion while Dex retains the run. Claim numbers must never be reused, including after retention expires, to preserve payment identity.

## Run

Requires Go and a compatible Dex Server. This project was built with Go 1.26.5, Dex Go SDK v1.45.16, dexcli v1.47.20 and server-zd v0.1.37.

```sh
./check.sh
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions --zd-data-dir .dex-data
# In another terminal, use the server address printed by dexcli:
DEX_ADDRESS=127.0.0.1:8801 go run ./cmd/controller
```

The controller reads one JSON command per line, returning one JSON result per line. It starts a Worker and waits for registration. For example:

```json
{"action":"start","claim":{"number":"1001","employee":"alice","manager":"maria","amountCents":60000,"description":"Travel"}}
{"action":"get","number":"1001"}
{"action":"decide","number":"1001","decision":{"actor":"maria","role":"manager","approved":true,"comment":"Approved"}}
{"action":"get","number":"1001"}
```

For escalated claims use `"actor":"finance-director","role":"finance_director"`. Status values are `awaiting_manager`, `awaiting_finance_director`, `approved`, `rejected`, and `paid`. A start is idempotent for the same complete claim and conflicts for a different claim using the same number. A successful start means Dex accepted it, not that the initial step has completed. An invalid claim fails that step; supply a nonempty number, employee, manager and description and a positive amount.

To exercise escalation without waiting three days, use `dexcli flow skip-timer claim-1001 --server 127.0.0.1:8801 --step-type awaitManager --condition-index 0 --yes` once the manager wait is active. This is a development operation, not an employee action. No UI or real external service is included.
