# Expense claims

Each claim number owns one Dex Flow. Submission stores the claim and its initial review state together. Claims up to and including $500.00 are approved automatically. Larger claims get a durable manager timer. At the 72-hour cutoff the finance director becomes eligible, even if the timer's Worker is delayed.

The decision RPC and timer Execute share the review Attribute lock. An accepted decision records the actor, role, outcome, and optional comment. An approval schedules payroll in that same commit. Payroll runs without the review lock and writes a separate receipt Attribute. Failed payroll attempts use Dex backoff. If a retry window runs out, a durable timer starts another window with the same reference.

Paid and rejected claims remain readable as idle Dex runs. The process has no overall timeout or automatic purge policy, so a finance director can decide whenever they are ready and old claim numbers remain reserved.

## Run locally

Use Go 1.24 or later and a running Dex Server. The application pins the released Dex Go SDK v1.45.17 and BlobCache v0.1.2 in `go.mod`.

```sh
go build -o expense-controller ./cmd/expense-controller
```

For a local Dex instance, choose free ports and an application-owned state directory.

```sh
dexcli dev -dex-port 18801 -web-port 18802 -zd-data-dir .local/dex-state -open=false -connectors-mcp=false
```

With `DEX_TEST_SERVICES_URL` set to the supplied service base URL, start the controller and its pull Worker in one process. Point it at the Dex address printed by your server.

```sh
./expense-controller -dex-address 127.0.0.1:18801 -listen 127.0.0.1:8080 -finance-director director-1
```

The controller accepts loopback connections and trusts the caller to supply its authenticated actor ID in `X-Actor`. It checks that ID against the claim's employee, manager, or finance director. The manager is supplied with the claim. The configured finance director is captured when the claim is submitted, so changing the configuration affects future claims. The manager window is 72 elapsed hours from when the controller receives a valid submission. Amounts are positive decimal US dollars with up to two fractional digits. Claim numbers are unique in this application and are compared exactly.

## HTTP controller

Submit a claim as the employee.

```sh
curl -sS http://127.0.0.1:8080/claims \
  -H 'X-Actor: employee-1' -H 'Content-Type: application/json' \
  -d '{"claim_number":"EXP-123","employee":"employee-1","manager":"manager-1","amount_usd":650.25,"description":"Client visit"}'
```

A successful submission returns HTTP 202. Repeating the same claim returns 202 for the existing claim. Changing the payload while reusing the claim number returns HTTP 409.

Read a claim as its employee, manager, or finance director. URL-encode the claim number as one path segment.

```sh
curl -sS http://127.0.0.1:8080/claims/EXP-123 -H 'X-Actor: employee-1'
```

The response includes the claim and its `status`. Pending claims expose `pending_role` and `pending_actor`. The status values are `awaiting_manager`, `awaiting_finance_director`, `approved`, `rejected`, and `paid`. Claims stay `approved` while payroll retries and become `paid` with a `payment_number` once Dex records the receipt. Human decisions include the actor, role, outcome, decision time, and comment when supplied.

Approve or reject a claim as the current approver. The finance director uses the same endpoint with their actor ID and the role `finance_director`.

```sh
curl -sS http://127.0.0.1:8080/claims/EXP-123/decision \
  -H 'X-Actor: manager-1' -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: manager-1-EXP-123-decision' \
  -d '{"role":"manager","outcome":"approve","comment":"Receipts checked"}'
```

Use `approve` or `reject` for the outcome. The comment is optional. An accepted decision returns HTTP 200 and `"accepted": true`. A late or losing decision returns HTTP 409 and `"accepted": false` with a reason. An actor claiming a role assigned to someone else receives HTTP 403. For an ambiguous response, retry with the same actor, body, and idempotency key. Use a new key for each distinct action.

## Checks

```sh
go test ./...
go vet ./...
go build ./...
dexcli visualize expense/flow.go --json --lint app --out -
```
