# Expense claims (Dex, TypeScript)

One `ExpenseClaimFlow` per claim; Flow ID = claim number. SDK `@superdurable/dex` 1.45.17 (exact in package.json).

Run: start a Dex server (`dexcli dev`), then
`DEX_FLOW_SERVICE_ADDRESS=127.0.0.1:8801 DEX_TEST_SERVICES_URL=... PORT=3000 npm start`
(`MANAGER_DEADLINE_MS` overrides the 3-day manager window, for testing).

Controller:
- `POST /claims` `{claimNumber, employee, manager, amountUsd, description}` → 202 (409 if the number exists with different content; identical retry is idempotent)
- `GET /claims/:n` → status (`pending_manager|pending_finance_director|approved|rejected|paid`), `awaitingDecisionFrom`, `decision` (source auto/manager/finance_director, comment), `paymentNumber`
- `POST /claims/:n/decision` `{role: "manager"|"finance_director", decidedBy, approve, comment?}` → 200 `{accepted:true}` or 409 `{accepted:false, reason}`

Design: a single `claim-state` Attribute is the source of truth. The decision RPC and the escalation/decision Steps share its lock, so exactly one decision counts; losers get `accepted:false`. Reimburse uses reference `expense-claim-<number>` and retries for up to 30 days (503/504 are retried with the same reference).
