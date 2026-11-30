# Expense claims

Each claim number identifies one Dex Flow. The starting transaction stores the
claim and its review state. Claims through $500 enter payroll directly. Others
open a manager review window anchored to submission, with a durable Dex Timer
that transfers review to the finance director. The timer and the decision RPC
share the review lock. The RPC checks the deadline under that lock so a delayed
timer cannot extend the manager's window.

An accepted review commits the decision and, for approval, schedules payroll
in the same transaction. The payroll Step sends a stable reference derived
from the claim number on every attempt. Its payment number is a separate
Attribute, so an outage does not block claim reads or decision responses.

## Run locally

Use Node.js 22 or 24. Install and compile with `npm ci` and `npm run build`.
The application uses the released `@superdurable/dex` SDK pinned in the lockfile.

1. Set `DEX_SERVER_ADDRESS` to your Dex gRPC address. It defaults to
   `127.0.0.1:8801`. If starting a local `dexcli dev`, use available gRPC and
   Web ports and a dedicated state directory.
2. Set `DEX_TEST_SERVICES_URL` to the provided service base URL from
   [SERVICES.md](SERVICES.md).
3. Run `npm start`. The controller listens on loopback, on `PORT` (default
   `3000`). Set `PORT=0` to use an available port and read it from the startup
   log. The Worker starts in the same process. `DEX_BLOB_CACHE_DIR` optionally
   overrides the default local cache directory.

## HTTP actions

| Method and path | Request | Result |
| --- | --- | --- |
| `POST /claims` | `{"claim_number":"EXP-42","employee":"E17","manager":"M4","amount_usd":725,"description":"Conference travel"}` | `201` with the claim number, Flow ID, and Run ID. An identical submission returns the same run. A different claim using that number returns `409`. |
| `GET /claims/EXP-42` | | `200` with the claim, status, assigned reviewer, active manager deadline if applicable, accepted decision if any, and payment number when paid. |
| `POST /claims/EXP-42/decisions` | `{"role":"manager","decision":"approve","comment":"Within policy"}` | `200` with `accepted: true`, or `409` with `accepted: false` and the reason. |

URL-encode the claim number in the path. Decision roles are `manager` and
`finance_director`. Decision values are `approve` and `reject`. The comment
is optional. Supply a distinct `Idempotency-Key` header for each new decision.
Reuse that key with the same body if the response is lost or the controller
returns a transient error.

The status values are `pending_manager`, `pending_finance_director`,
`approved`, `rejected`, and `paid`. An approved claim remains visible as
`approved` during payroll retries. Retries back off to one minute and restart
after a 24-hour retry cycle, with the same payroll reference on every attempt.
Rejected and paid claims remain readable in Dex because their Flows stay
open with no active Steps.

## Assumptions

Claim numbers are unique across the payroll service and amounts are positive
USD values. Three days means 72 elapsed hours from submission. The first
eligible decision admitted under the review lock wins. The controller is a
trusted local integration. Its caller authenticates employees and reviewers,
checks that a manager is the one assigned to the claim, and only submits the
authenticated reviewer's role.

Run `npm run check` for type checking and
`dexcli visualize src/expense-claim-flow.ts --json --lint app --out -` for
Flow graph validation.
