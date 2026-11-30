# Expense claims on Dex (TypeScript, SDK @superdurable/dex 1.45.16, dexcli 1.47.20)

- `src/expense-claim-flow.ts` – the process: one `ExpenseClaimFlow` per claim (Flow ID `expense-claim-<number>`).
- `src/controller.ts` – minimal boundary: `submitClaim`, `decideAsManager`, `decideAsFinanceDirector`, `getClaimState`.
- `src/payroll.ts` – fixed-result payroll stub. `src/demo.ts` – scenario run.

Run: Node 22/24, `npm i`, `dexcli dev` in one terminal, `npm run demo` in another. `npm run check` type-checks; `npm run fdg` renders the graph (needs typescript 5.9.x).
Amounts are integer USD cents (auto-approval limit 50000).
