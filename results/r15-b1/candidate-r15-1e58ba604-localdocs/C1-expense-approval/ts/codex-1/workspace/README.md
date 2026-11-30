# Expense claims

One Dex Flow owns each claim number. Submission records the claim and its
initial status in a Dex Attribute. The manager has 72 elapsed hours from
submission. A durable timer advances the claim to the finance director, and
the decision RPC enforces the same cutoff even if timer processing is delayed.
The timer and decision RPC share a lock. The accepted decision commits with
its status and, on approval, starts the reimbursement Step.

The payroll Step calls the provided service with a reference derived from
the claim identity. Dex retries ambiguous or unavailable results with this
same reference. A confirmed response commits the paid state and payment number.

## Run

Use Node.js 22 or 24, a compatible Dex Server, and the provided payroll
service. This app pins the released `@superdurable/dex` TypeScript SDK.

```sh
npm ci
npm run build
DEX_FLOW_SERVICE_ADDRESS=127.0.0.1:8801 PORT=3000 node dist/main.js
```

Set `DEX_TEST_SERVICES_URL` in the environment before launching. The
controller binds to loopback and runs the Dex Worker in the same process.
`DEX_FLOW_SERVICE_ADDRESS` defaults to `127.0.0.1:8801`. Use `PORT=0` to
have the OS select a free controller port. Use `DEX_BLOB_CACHE_DIR` to give
each controller process its own local cache directory if running several.

Set `FINANCE_DIRECTOR_ID` to the director's user ID. It defaults to
`finance-director`. The director ID is captured at submission for each claim.

## Controller

| Method and path | Request and result |
| --- | --- |
| `POST /claims` | Send `claimNumber`, `employee`, `manager`, `amountUsd`, and `description`. Returns the current claim with HTTP 201, or HTTP 409 if the claim number already exists. |
| `GET /claims/{claimNumber}` | Returns the claim, its current status, the current `approver` or `null`, any recorded `decision`, and `paymentNumber` once paid. |
| `POST /claims/{claimNumber}/decisions` | Send `role` (`manager` or `financeDirector`), `actor` (user ID), `outcome` (`approve` or `reject`), and an optional `comment`. HTTP 200 means `accepted: true`. HTTP 409 means `accepted: false`, with reason `wrong_approver` or `already_decided`. |

Use a URL-encoded claim number in paths. A decision caller can supply a
unique `Idempotency-Key` per action and reuse it with the same body to
recover the original result after a lost response. Missing claims return
HTTP 404. The statuses are `awaiting_manager`, `awaiting_finance_director`,
`approved`, `rejected`, and `paid`. An approved claim remains approved
while payroll retries.

```sh
curl -s http://127.0.0.1:3000/claims \
  -H 'Content-Type: application/json' \
  -d '{"claimNumber":"EXP-42","employee":"ada","manager":"rita","amountUsd":620,"description":"Conference travel"}'

curl -s http://127.0.0.1:3000/claims/EXP-42/decisions \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: EXP-42-rita-1' \
  -d '{"role":"manager","actor":"rita","outcome":"approve","comment":"Receipt verified"}'

curl -s http://127.0.0.1:3000/claims/EXP-42
```

## Operational assumptions

- Claim numbers identify one reimbursement. Amounts are nonnegative USD with up to two decimal places.
- The controller is an internal interface. It checks the actor ID and role against the current approver. The calling system supplies verified actor IDs and controls access to claim reads.
- The deadline starts when the controller admits submission. It uses elapsed time, including weekends. Each decision is evaluated while it holds the Dex lock.
- Paid and rejected claims have no active Steps. Their Flows stay open so the claim state and number remain available in Dex beyond closed-run retention.
- Payroll retries run in Dex with exponential backoff and a durable pause between retry cycles. A claim uses the same payroll reference across every cycle and after Worker restarts.
