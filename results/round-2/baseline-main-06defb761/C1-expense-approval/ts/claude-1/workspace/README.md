# Expense claims (Dex, TypeScript)

- `src/expense-claim-flow.ts` – `ExpenseClaimFlow` (one Flow per claim, Flow ID `expense-claim-<claimNumber>`).
- `src/payroll.ts` – payroll port plus a fixed-result fake.
- `src/registry.ts` – Registry, Worker and Client wiring.
- `src/controller.ts` – `submitClaim`, `decideClaim`, `getClaimState`.
- `src/smoke.ts` – demo: `dexcli dev`, then `npm run build && node dist/smoke.js localhost:8801`.

Design notes
- Claim status is one locked Attribute. The decision RPC and the 3-day escalation both lock it, so only one decision counts. The loser gets `accepted: false` with a reason.
- Escalation moves the status to `pending-finance-director`. After that, manager decisions are rejected.
- Payment uses reference `expense-claim-<claimNumber>`, so retries after a timeout or outage are one payment. Retries run up to 7 days per budget, then restart.
- The controller does not authenticate. Check that callers are the claim's manager or the finance director before calling `decideClaim`. The Flow also checks the manager ID matches.
