# Expense claims on Dex

- `src/claim-flow.ts` – `ExpenseClaimFlow` (one Flow per claim, Flow ID `expense-claim-<claimNumber>`).
- `src/payroll.ts` – payroll HTTP client. `src/app.ts` – Worker + Client wiring. `src/main.ts` – minimal HTTP controller.

Run: `npm install`, then `DEX_TEST_SERVICES_URL=... DEX_FLOW_SERVICE_ADDRESS=host:port PORT=3000 npm start`
(`DEX_FLOW_SERVICE_ADDRESS` defaults to 127.0.0.1:8801, `PORT` to 3000).

Controller:
- `POST /claims` `{claimNumber, employee, manager, amountUsd, description}` – submit (repeat submit = same claim).
- `POST /claims/:n/decisions` `{role: "manager"|"finance-director", approved, comment?, actor?}` – 200 accepted, 409 not accepted (with reason).
- `GET /claims/:n` – `status` (submitted | pending-approval | approved | rejected | paid), `pendingDecider`, `decision` (who decided), `paymentNumber`.

Design notes / assumptions
- Decisions run in an RPC holding one lock on the claim record; the first decision moves the claim to "decided", later ones get `accepted:false`. The 3-day Timer step takes the same lock, so a decision accepted just before escalation still counts; after escalation manager decisions are refused.
- Payment uses reference `expense-claim-<claimNumber>`; failures/timeouts are retried (up to 30 days, backoff max 60 s).
- The Flow stays open after approval/rejection/payment so the state stays readable (closed runs are purged after 7 days by default).
- If `actor` is given for a manager decision it must equal the claim's manager; finance director identity is not checked (no director is defined in the claim). No authentication in the controller.
- `EXPENSE_ESCALATION_MS` overrides the 3-day deadline (testing only). Amounts of exactly 500 are auto-approved.
- Not done: `dexcli visualize` check; I tested manually against my own `dexcli dev` (stopped).
