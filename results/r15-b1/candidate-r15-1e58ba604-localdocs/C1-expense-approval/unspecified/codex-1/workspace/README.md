# Expense claims

Dex owns one durable Flow per claim number. Submission commits the claim and its
initial state. A claim of $500 or less starts approved. For larger claims, a
Dex Timer opens finance approval after 72 hours. A shared Dex Attribute lock
serializes the timer transition and the decision RPC. The RPC also checks the
deadline at admission and commits an accepted decision together with its next
Step. A late or conflicting decision returns an explicit refusal.

Payroll runs in a separate Step with a stable reference per claim. Dex retries
failed attempts and durably schedules a new retry window after an extended
outage. Successful reimbursement records the provider's payment number. A
direct Dex Attribute read serves the current claim state.

## Run locally

Requires Node.js 22 or 24, a Dex server, and the payroll service described in
[SERVICES.md](SERVICES.md). The Worker and HTTP controller run in the same process.

```sh
npm ci
npm run build
DEX_SERVER_ADDRESS=127.0.0.1:8801 FINANCE_DIRECTOR_ID=finance-director PORT=8080 node dist/main.js
```

Set `DEX_TEST_SERVICES_URL` to the provided base URL before starting the process.
Use the address printed by your Dex server for `DEX_SERVER_ADDRESS`. The
controller listens on loopback. Set `PORT=0` to have the OS choose a free port.
The optional `DEX_BLOB_CACHE_DIR` defaults to `.local/blob-cache`.

If you need a local Dex server, run `dexcli dev` with unused ports and its own
state directory. The following command uses ports 18901 and 18902.

```sh
dexcli dev --dex-port 18901 --web-port 18902 --zd-data-dir .local/dex-dev --connectors-mcp=false --open=false
```

## Controller

Each claim operation takes an `X-Actor` header. For local use, callers supply
their identity. In a deployment, a trusted gateway must authenticate callers and
supply that header. The employee submits their own claim. The recorded employee,
manager, and finance director can read it. Only the actor assigned to the role
named in the decision can exercise that role.

Submit a claim as the employee.

```sh
curl -i http://127.0.0.1:8080/claims \
  -H 'X-Actor: alice' -H 'Content-Type: application/json' \
  -d '{"claim_number":"EXP-1042","employee":"alice","manager":"maria","amount_usd":750.25,"description":"Conference registration"}'
```

A successful submission returns HTTP 201 with the claim number, Flow ID, and
Run ID. Repeating the same submission returns those same identifiers. Different
details under an existing claim number return HTTP 409.

Read the latest claim state as an employee or reviewer.

```sh
curl http://127.0.0.1:8080/claims/EXP-1042 -H 'X-Actor: alice'
```

The response includes `status`, `decision_required_from`, `assigned_to`, the
accepted decision and optional comment, and `payment_number` once paid. States
are `pending_manager`, `pending_finance_director`, `approved`, `rejected`, and
`paid`. An approved claim stays approved during payroll retries.

Approve or reject as the current reviewer.

```sh
curl -i http://127.0.0.1:8080/claims/EXP-1042/decisions \
  -H 'X-Actor: maria' -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: exp-1042-review-1' \
  -d '{"source":"manager","outcome":"approve","comment":"Receipt reviewed"}'
```

Use `outcome: "reject"` to reject. For finance review, use
`source: "finance_director"` and the configured director's identity. The
director's identity is recorded at submission. A decision returns HTTP 200
with `accepted: true` after Dex commits it. An ineligible or losing decision
returns `accepted: false` with a reason and HTTP 409, or HTTP 403 for the wrong
actor. A `review_in_progress` refusal means the request could not acquire the
review lock and can be retried. Supply a distinct `Idempotency-Key` per logical
decision and resend the same key and body after an interrupted request to
recover its result.

## Operating assumptions

- Claim numbers are globally unique and are never recycled. Amounts are positive
  USD values in whole cents.
- The manager window is 72 elapsed hours from submission. At the cutoff, new
  decisions belong to the finance director, even if the timer Step is still
  waiting for a Worker.
- The payroll service owns payment deduplication. Each retry uses
  `expense-claim:<claim_number>` as its reference. Dex keeps trying across
  outages and records the payment number from the service.
- After payment or rejection the Flow has no scheduled work. It stays open so
  the claim remains readable in Dex and the claim number stays reserved.
