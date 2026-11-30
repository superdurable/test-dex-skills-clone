# Expense claims

One `ExpenseClaimFlow` owns each claim. The Flow ID is `expense-` plus the claim number; IDs cannot be reused. Amounts are positive integer US cents. The initial step stores the claim and routes amounts at or below 50,000 cents directly to payment. Larger amounts wait for the manager until 72 hours after the Flow start. A durable timer advances the state to the finance director, who has no deadline. The manager decision RPC and the timer's transition both lock the state attribute; the RPC checks the deadline as well as the assignee. A successful decision is stored with its actor, role and optional comment. Rejections close the run; approvals schedule payroll. The result of a competing or late decision says it was not accepted. Lock conflicts are retried until the caller's context expires.

The payroll step uses the stable Flow ID as the payment reference and a 30-second attempt timeout. Failed calls retry with bounded backoff; an exhausted four-hour retry budget schedules a fresh retry cycle. The fixed payroll implementation always returns the same payment number for a reference. A real implementation must honor the same idempotency contract, including after timeouts, and return the existing payment number on repeat. Dex stores the paid state and payment number after a successful response. A failed or interrupted Worker can repeat a call, so exactly-once payment depends on the payroll service's stated reference guarantee. There is no real integration or credential.

The state attribute is the only business store. Reads work on retained closed runs as well as active ones; Dex retention settings determine how long. The initial start is asynchronous, so a read before the first Step commits reports initialization in progress. No SubFlows, external stores, or connectors are needed for these fixed services. The JSON command interface is a minimal trusted controller, not an authenticated public API: a real boundary must authenticate callers, obtain actor identity from that authentication, and authorize claim creation and reads rather than trusting supplied identifiers. The Flow validates the actor and role against the assigned manager or director. The clock must be synchronized across Workers for the deadline check. A delayed timer may leave the state temporarily showing the manager after the deadline while the escalation is queued; a late manager decision is still rejected.

## Run

Requires Go, Dex CLI and a compatible local Dex Server. In one terminal:

```sh
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions
```

In another terminal, run `go run ./cmd/claims` (set `DEX_ADDRESS` if the Server is elsewhere). Send one JSON object per line. Each response is one JSON object. Example:

```json
{"action":"start","claim":{"number":"C-1","employee":"employee-1","manager":"manager-1","financeDirector":"director-1","amountCents":60000,"description":"Travel"}}
{"action":"read","number":"C-1"}
{"action":"decide","number":"C-1","requestId":"C-1-decision-1","decision":{"actor":"manager-1","source":"manager","approved":true,"comment":"Approved"}}
{"action":"read","number":"C-1"}
```

The finance director uses `source: "finance_director"`. `approved: false` rejects. Each logical decision must have a unique `requestId`; retry an ambiguous error with the same ID and identical input. `accepted: false` means the decision did not count; a transport error may have an unknown outcome. A start request uses a hash of the full claim as its request ID and rejects reuse of the claim number with different contents. The controller returns accepted starts without waiting for initial processing.

Run `scripts/check.sh` to render FDG 2.0 and run formatting, vet and build checks. No UI is included. Dex Web is available from `dexcli dev` for inspection, but this example exposes its typed actions through the controller and does not provide a production authorization boundary.
