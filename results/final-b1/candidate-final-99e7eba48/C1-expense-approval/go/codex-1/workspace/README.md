# Expense claims

A Go Dex application, using sdk-go v1.45.16 and dexcli v1.48.0. One durable Flow owns each claim. The controller is a minimal local demonstration API; it is not an authenticated production boundary.

## Run

```sh
dexcli visualize claim/flow.go --schema-version 2.0 --json --out definitions/expense
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions --zd-data-dir .dex-data
DEX_ADDRESS=127.0.0.1:8801 FINANCE_DIRECTOR=finance-director go run ./cmd/expenses
```

The default controller address is localhost:8080 (it binds all interfaces). Dex Web is at the address printed by dexcli. Build with `go build ./...`; `go test ./...` checks compilation. Use a private network for this demonstration.

```sh
curl -X POST localhost:8080/claims -d '{"number":"C-1","employee":"alice","manager":"morgan","amount_cents":50100,"description":"travel"}'
curl localhost:8080/claims/C-1
curl -X POST localhost:8080/claims/C-1/decision -d '{"actor":"morgan","role":"manager","approve":true,"comment":"OK"}'
```

Decision role is `manager` or `finance_director`. A decision response returns `accepted: true`, or HTTP 409 with `accepted: false` when stale or ineligible. Reads can briefly fail just after start until the first Step commits. A transport timeout is an unknown outcome: read the claim before retrying a decision. Flow IDs cannot be reused. Starting identical input again uses the same request ID; a different request for the same number conflicts.

## Model and assumptions

Amounts are positive integer USD cents, avoiding floating point. Claim numbers are unique and cannot contain `/`. The supplied manager is the employee's manager; the configured director identity is stable for all open runs. Automatic approval applies through $500. For larger claims a single durable 72-hour Timer races the manager signal. The manager RPC and escalation Step share a state lock: the first committed transition wins, and the timer transition makes the director the sole eligible decision maker. Each accepted human decision stores its role, actor, outcome, and optional comment. A lock conflict is retried by the controller. Rejection ends the Flow; approval starts payment. State and payment number remain in a retained Dex Attribute. No UI or connector is required.

Payroll is an injected interface. The supplied fixed-result function computes the same payment number for the same reference and makes no real payment. The payment Step calls it with a stable reference derived from the unique Flow ID, with a ten-second call timeout, heartbeats and repeated calls. A real payroll implementation must honor that reference across timeouts and restarts and return the original payment number for repeated calls; that property is required for exactly-once payment. It must classify permanent failures and provide operator recovery before production. Each Step attempt has a 24-hour limit and Dex's retry budget spans 365 days; exhausted retries require operator intervention. The fixed function cannot verify real payroll outage or timeout behavior.

The API accepts asserted actor names and has no authentication. Before use by employees, place it behind a trusted service that authenticates callers, derives the actor and role from trusted identity, and authorizes claim creation and reads. Do not expose Dex Server or this demonstration controller directly to untrusted users. FINANCE_DIRECTOR must not be changed while claims await its decision without a migration.

The local mock accepts every payroll call, so provider reconciliation, prolonged outages, and restart recovery are not proven by the demonstration. Flow state is authoritative; no external database is used. Reimbursement status may remain `approved` while the payroll call is in flight or retrying.
