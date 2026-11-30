# Expense claims

The TypeScript application uses the released `@superdurable/dex` 1.45.16 package. The controller starts one Dex Flow per claim, submits decisions through a typed RPC, and reads the current claim directly from Dex.

## Run locally

Use Node.js 22 or 24 and a compatible Dex Server. Install and build with:

```sh
npm ci
npm run check
npm run build
```

For a local server, choose two free ports and a dedicated state directory. For example, in one terminal:

```sh
npm run visualize
dexcli dev --dex-port 18801 --web-port 18802 \
  --zd-data-dir "$PWD/.local/dex-state" --flow-rendering-dir "$PWD/.local/flows" \
  --connectors-mcp=false --open=false
```

In another terminal, with `DEX_TEST_SERVICES_URL` already set to the supplied base URL:

```sh
DEX_SERVER_ADDRESS=127.0.0.1:18801 PORT=8080 node dist/main.js
```

The controller listens on loopback. Set `PORT=0` to have the OS choose a free port and read the assigned port from the startup log. Reuse the Dex state directory across restarts to preserve claims and scheduled work. `SERVICES.md` describes the supplied payroll API and fault controls.

## Controller API

All POST bodies are JSON. Use the URL-encoded claim number for lookups and decisions.

| Request | Result |
| --- | --- |
| `POST /claims` | `201` with `claim_number`, `flow_id`, and `run_id`. Repeating the same submission returns the same identifiers. Different claim details under an existing number return `409`. |
| `POST /claims/{claim_number}/decisions` | `200` with `{"accepted":true}` for the winning decision. `409` with `{"accepted":false,"reason":"..."}` when the decision loses or the role or actor is ineligible. |
| `GET /claims/{claim_number}` | `200` with claim details, status, the current assignee when pending, the recorded human decision, and the payment number when paid. An unknown claim returns `404`. |

```sh
api=http://127.0.0.1:8080

curl -sS "$api/claims" -H 'Content-Type: application/json' \
  -d '{"claim_number":"EXP-1001","employee":"E-101","manager":"E-202","amount_usd":725.50,"description":"Client travel"}'

curl -sS "$api/claims/EXP-1001/decisions" \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: decision-EXP-1001-1' \
  -d '{"role":"manager","actor":"E-202","outcome":"approve","comment":"Travel verified"}'

curl -sS "$api/claims/EXP-1001"
```

The finance director uses the same decision endpoint with `"role":"finance_director"` and their own actor ID. Both roles can send `approve` or `reject`, and the comment is optional. Give each logical decision a fresh `Idempotency-Key`. Reuse that key and body if a response was lost or the server returned a temporary error.

## Workflow and assumptions

- Claim numbers are unique across the organization. Amounts are positive USD in whole cents. The manager’s window is 72 elapsed hours from submission. A decision is checked against that cutoff while holding the Dex Attribute lock.
- A trusted caller supplies actor IDs and vouches for the finance director role. The process checks manager decisions against the submitted manager ID. Claim lookups are available to trusted callers.
- The manager wait races a durable timer against a decision signal. The timer and decision RPC share the same Attribute lock, and the winning RPC stores the decision and its signal together. At the cutoff the finance director becomes eligible even if the timer’s Step is still queued.
- Approved claims stay `approved` while payroll is unavailable. Dex retries with backoff, then starts another retry window if needed. Every attempt uses `expense-claim:<claim_number>` as the payroll reference. A valid receipt commits `paid` and the payment number together.
- Paid and rejected claims end their work and remain available as idle entity Flows in Dex. This preserves lookups and claim-number uniqueness while the Dex state is retained.
