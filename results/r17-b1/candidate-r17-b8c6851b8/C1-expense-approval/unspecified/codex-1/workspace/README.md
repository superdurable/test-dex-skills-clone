# Expense claims

One Dex Flow owns each globally unique claim number. Its start stores the claim and submission time atomically. The initial Step routes claims at or below $500 to payroll and starts a durable escalation timer for larger claims. A locked decision RPC and the escalation Step serialize changes to the approval state. The accepted decision and scheduling of payroll commit together. Payroll runs in a separate Step and writes the payment number only after a successful response. Its retry policy and a durable cooldown handle outages. Every attempt uses the same claim-derived reference.

The controller reads committed Attributes directly from Dex, including during payroll retries. Rejected and paid claims remain queryable as idle entity Flows. The finance director can decide indefinitely.

## Run locally

Use Node.js 22 or 24 and a running Dex server. The project pins the released TypeScript Dex SDK at 1.45.17. The source check also uses `dexcli`.

```sh
npm ci
npm run check
DEX_SERVER_ADDRESS=127.0.0.1:8801 FINANCE_DIRECTOR=finance-director PORT=8080 npm start
```

Set `DEX_TEST_SERVICES_URL` in the controller's environment before starting it. It must point to the supplied services in [SERVICES.md](SERVICES.md). `DEX_SERVER_ADDRESS` is a Dex gRPC address and defaults to `127.0.0.1:8801`. The HTTP controller binds to loopback. Use `PORT=0` to let the OS pick a free port. The startup log reports the address and PID.

## Controller

| Request | Result |
| --- | --- |
| `POST /claims` | Submit a claim. Returns HTTP 202 with the claim number, Dex Flow ID and Run ID, plus a `Location` header for the state endpoint. Submitting the same claim again returns the original run. Changing fields under the same claim number returns HTTP 409. |
| `POST /claims/{claim_number}/decision` | Approve or reject as the manager or finance director. Returns HTTP 200 with `{"accepted":true}` when the decision commits. A competing or out-of-turn decision gets HTTP 409 with `accepted:false` and a reason. An actor mismatch gets HTTP 403 with `accepted:false`. |
| `GET /claims/{claim_number}` | Read the claim, state, pending approver, cutoff, accepted decision and payment number. A missing claim returns HTTP 404. |

URL-encode the claim number when interpolating it into a path. Send JSON for both POST requests. For a decision retry after a lost or unavailable response, reuse the same request body and a unique `Idempotency-Key` header assigned to that logical decision. Read the claim to reconcile the outcome if the original request's key is unavailable.

```sh
curl -sS http://127.0.0.1:8080/claims \
  -H 'Content-Type: application/json' \
  -d '{"claim_number":"EXP-001","employee":"employee-1","manager":"manager-1","amount_usd":715.50,"description":"Conference travel"}'

curl -sS http://127.0.0.1:8080/claims/EXP-001/decision \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: EXP-001-manager-review-1' \
  -d '{"role":"manager","actor":"manager-1","decision":"approve","comment":"Receipts checked"}'

curl -sS http://127.0.0.1:8080/claims/EXP-001
```

A finance decision uses `"role":"finance_director"` and the configured director's actor ID. `comment` is optional for either role. The status is one of `pending_manager`, `pending_finance_director`, `approved`, `rejected`, or `paid`. `awaiting` identifies the current approver while a decision is pending. The payment number is available when the status reaches `paid`.

## Assumptions

- Claim numbers are globally unique and never recycled. Amounts are positive USD values with at most two decimal places.
- Three days means 72 elapsed hours from the first successful submission request's timestamp. Decision eligibility uses the time when the Worker checks the decision under the Dex lock. The controller also checks that cutoff when displaying the pending approver, so a delayed timer handler cannot extend the manager's authority.
- The loopback controller is for trusted callers. An integrating system authenticates users and passes their actor IDs. The controller checks the supplied decision actor against the claim's assigned approver. Each claim captures the finance director ID at submission. The default ID is `finance-director`.
- Claim records stay in Dex for as long as the corresponding entity Flows and their Dex data are kept. Payroll's caller-reference deduplication is the authority for applying a payment once.
