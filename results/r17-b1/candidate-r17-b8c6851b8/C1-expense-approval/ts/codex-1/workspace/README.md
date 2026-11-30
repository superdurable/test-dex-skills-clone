# Expense claims

One Dex Flow owns each claim number and keeps its submitted details, review state, and payroll receipt in durable Attributes. Submission commits the initial review state and the manager's cutoff with the Flow start. Amounts up to and including USD 500 are approved at submission.

A durable timer escalates a pending manager review. The timer and decision RPC share a lock on the review Attribute. The RPC checks the active reviewer and the cutoff inside that lock. It commits the accepted decision and schedules payroll for an approval in the same transaction. Payroll runs in its own unlocked Step and stores the receipt on success. Dex retries failed attempts and starts a new retry cycle after a durable cooldown if the current retry policy is exhausted. All attempts use one reference per claim number.

The Flow stays open with no active Steps once a claim is rejected or paid, so the claim remains readable and its number stays reserved independently of Dex's closed-run retention window.

## Run locally

Use Node.js 22 or 24. Point the app at a running Dex gRPC server and export the
provided `DEX_TEST_SERVICES_URL`. The Worker and HTTP controller run in the
same process.

```sh
npm ci
npm run build
DEX_FLOW_SERVICE_ADDRESS=127.0.0.1:8801 FINANCE_DIRECTOR_ID=finance-director npm start
```

The controller binds to `127.0.0.1:3000` by default. Set `HOST` or `PORT` to
override it. `PORT=0` selects a free port and prints it at startup.
`DEX_BLOB_CACHE_DIR` defaults to `.dex/blob-cache`. To check the source and
the Dex Flow Definition Graph, run `npm run check` and `npm run visualize`.

## Controller API

Send JSON request bodies and set `X-Actor` to the authenticated caller's
identity. The local controller trusts this header. When exposing it to users,
place it behind an authentication layer that sets the header and prevents
callers from overriding it.

| Method and path | Inputs and result |
| --- | --- |
| `POST /claims` | The employee sends `claim_number`, `employee`, `manager`, `amount_usd` and `description`. Returns HTTP 202 with the claim number and a `Location` header. Submitting the same claim again is safe. Reusing its number with different details returns HTTP 409. |
| `GET /claims/{claim_number}` | The employee, manager, or finance director reads the claim. The response includes `status`, `pending_reviewer` with the role and actor when a decision is due, the accepted `decision`, and `payment_number` when paid. |
| `POST /claims/{claim_number}/decisions` | The designated reviewer sends `role` (`manager` or `finance_director`), `decision` (`approve` or `reject`), and an optional `comment`. HTTP 200 with `accepted: true` confirms the recorded decision. Stale or losing decisions return HTTP 409 with `accepted: false` and a reason. An actor who does not match the stated role receives HTTP 403. |

The possible statuses are `pending_manager`, `pending_finance_director`,
`approved`, `rejected`, and `paid`. An approved claim stays `approved` while
payroll is pending or retrying. An automatic approval records the role
`automatic`. Use the same `Idempotency-Key` and body when retrying a decision
whose response was lost. Use a new key for each separate decision attempt.

```sh
curl -sS http://127.0.0.1:3000/claims -H 'X-Actor: employee-7' \
  -H 'Content-Type: application/json' \
  -d '{"claim_number":"EXP-42","employee":"employee-7","manager":"manager-1","amount_usd":650,"description":"Conference registration"}'

curl -sS http://127.0.0.1:3000/claims/EXP-42/decisions -H 'X-Actor: manager-1' \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: exp-42-manager-1' \
  -d '{"role":"manager","decision":"approve","comment":"Registration confirmed"}'

curl -sS http://127.0.0.1:3000/claims/EXP-42 -H 'X-Actor: employee-7'
```

## Assumptions

- Claim numbers are globally unique. The submit request supplies the employee's
  manager. `FINANCE_DIRECTOR_ID` supplies the director for new claims and
  defaults to `finance-director`. Each claim retains the identities assigned
  at submission.
- Amounts are positive USD values with at most two decimal places.
- The manager has 72 elapsed hours from submission. The manager's decision
  must enter the locked handler before the cutoff. After the cutoff, the
  finance director can decide even if processing the timer is delayed.
