# Expense claims

A local TypeScript Dex application. One retained `ExpenseClaimFlow` owns each claim. Amounts are positive integer USD cents; 50,000 cents is automatically approved. Larger claims wait three days for the named manager, then move to the named finance director with no deadline. Decisions contain the actor, source, result and optional comment. The manager wait races a durable timer with its decision channel. A shared Dex Attribute lock serializes decisions and the escalation transition; a decision commits its state and channel message together. Only the current named decision maker can succeed. An automatic approval has source `automatic`.

Payroll is a fixed-result function, `payrollPay` in `src/claim.ts`. Its reference is `expense:<claim number>`, stable across retries and restarts. The payment Step repeats the same reference after errors or timeouts, heartbeating during outages; the stored status remains approved until a payment number is returned. A real replacement must enforce the specified provider-side idempotency, return the same payment number for that reference, and honor its abort signal and ten-second timeout. The fixed stub cannot establish real provider behavior or simulate a timeout after payment. Retry attempts have a 24-hour method budget and a 365-day Dex retry budget; exhausted infrastructure retries require operator recovery.

## Run

Use Node 22 or 24, npm, and a compatible `dexcli` (the SDK is pinned to 1.45.16; the observed CLI was 1.48.0). `npm ci`, `npm run build`, and `npm run visualize` build and render the FDG 2.0 definition. Run `dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions --zd-data-dir .dex-data`, then `npm start` in another terminal. The controller listens on 127.0.0.1:3000; set `PORT`, `DEX_SERVER`, or `BLOB_CACHE_DIR` to change local configuration. No external connector or real service is used.

```
curl -X POST localhost:3000/claims -H 'content-type: application/json' -d '{"claimNumber":"C-1","employee":"alice","manager":"morgan","financeDirector":"frank","amountCents":75000,"description":"Travel"}'
curl localhost:3000/claims/C-1
curl -X POST localhost:3000/claims/C-1/decision -H 'content-type: application/json' -d '{"actor":"morgan","source":"manager","approved":true,"comment":"Approved"}'
```

A start returns 202 with Flow and run IDs; initializing is a temporary read state before the first Step commits. The same full request can be retried; a different request using the claim number conflicts. Decision calls return 200 with `accepted: true`, or 409 with `accepted: false` when another decision won, the actor is ineligible, or the claim is closed. A 503 contention response means retry; a transport failure or 500 may have an unknown outcome, so read the claim before retrying. GET reads the retained state, including after completion. The controller accepts actor IDs as trusted assertions for this local example: a real deployment must authenticate callers and bind the actor to the authenticated identity before invoking the Flow. Employees, managers and directors can all read locally; no access control is implemented.

## Design and operations

Claim numbers are unique and never reused, including after failed runs. The Flow ID is a SHA-256 hash of the claim number; the complete canonical start request supplies its request ID. Dex is the only application store. One Flow owns the lifecycle, state, and human decisions. No UI, SubFlow, or external database is used. The controller offers only start, decision, and state read; Dex Web supplies operational management. The application records the finance director as a start fact, since no directory service was specified. Decision input validation and identity checks are enforced at the controller and Flow respectively, but this example is not an authentication boundary.

Payment retries rely on the payroll service's idempotency contract, not on Dex executing a Step only once. The displayed payment number is the fixed stub's result. Retain Flow state for as long as claims must be read; configure production retention and access controls before deployment. Open Flow and Step type names and state schema must remain compatible across releases.
