# Expense claims on Dex (TypeScript)

- `src/expense-claim-flow.ts` – the process (`ExpenseClaimFlow`, one Flow per claim, Flow ID `expense-claim-<claimNumber>`).
- `src/controller.ts` – minimal controller: `submitClaim`, `managerDecides`, `financeDirectorDecides`, `retryPayment`, `getClaim`.
- `src/services.ts` – fixed-result payroll stand-in. `src/app.ts` – Worker + Client wiring.
- `src/acceptance.ts` – real-Server run of the main journeys.

Commands: `npm run build`, `npm run visualize` (FDG, must report valid), and
`dexcli dev` then `DEX_FLOW_SERVICE_ADDRESS=<printed address> npm run acceptance`.

Versions: `@superdurable/dex` 1.45.16, `dexcli` 1.47.20, TypeScript 5.9.3 (the analyzer crashed on TypeScript 7).

Rules: ≤ 500 USD auto-approved; otherwise manager has 3 days (durable Timer raced with the decision in one Step),
then only the finance director counts (no deadline). Decision RPCs share one Attribute lock with the escalation Step,
so one decision counts and the other gets `accepted: false`. Payment uses reference `expense-claim-<flowId>`,
retries with backoff up to 14 days, then waits for `retryPayment`.
