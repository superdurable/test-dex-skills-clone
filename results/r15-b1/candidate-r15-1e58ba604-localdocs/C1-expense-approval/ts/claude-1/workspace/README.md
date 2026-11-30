# Expense claims on Dex (TypeScript)

- `src/flow.ts` – `ExpenseClaimFlow` (one Flow per claim, Flow ID `expense-claim-<claimNumber>`).
- `src/main.ts` – Worker + minimal HTTP controller.

Run: `npm i`, start Dex (`dexcli dev`), then
`DEX_FLOW_SERVICE_ADDRESS=127.0.0.1:8801 DEX_TEST_SERVICES_URL=... PORT=3000 npm start`.

API:
- `POST /claims` `{claimNumber, employee, manager, amountUsd, description}` – submit (idempotent per claim number).
- `POST /claims/:n/decision` `{decidedBy: "manager"|"finance_director", actor, approve, comment?}` – 200 accepted, 409 `{accepted:false, reason}` if not accepted.
- `GET /claims/:n` – state: `awaiting_manager | awaiting_finance_director | approved | rejected | paid | payment_failed`, who must decide, the counting decision (with who decided and comment), `paymentNumber`.
- `POST /claims/:n/skip-manager-deadline` – operator/test hook that fires the 3-day timer now.

Assumptions:
- Exactly 500 USD is auto-approved. Manager decisions must come from the claim's named manager; any actor may act as finance director.
- A finance director decision before escalation, and a manager decision after it, are not accepted.
- Concurrent decisions are serialized by a lock on the status attribute; the first wins, the others get 409. A decision admitted just before the 3-day timer wins over escalation.
- Payment reference is `expense-claim-<claimNumber>`; retries for up to 14 days (backoff capped at 5 min). After that the state becomes `payment_failed` for manual follow-up.
- Rejected claims and the Flow end; auth/identity beyond the `actor` name is out of scope.
