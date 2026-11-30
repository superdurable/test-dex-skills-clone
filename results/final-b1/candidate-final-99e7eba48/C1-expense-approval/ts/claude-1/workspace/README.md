# Expense claims on Dex (TypeScript)

- `src/expense-claim-flow.ts` – the process (`ExpenseClaimFlow`, one Flow per claim, ID `expense-claim-<claimNumber>`).
- `src/expense-claim-controller.ts` – minimal controller: `submitClaim`, `decideClaim`, `getClaimState`.
- `src/services.ts` – fixed-result payroll stub. `src/main.ts` – wiring and demo (`npm start`).
- `test/integ` – real-server tests: `dexcli dev -dex-port 18801 -web-port 18802`, then
  `DEX_FLOW_SERVICE_ADDRESS=127.0.0.1:18801 npm run test:integ`.
- Checks: `npm run typecheck`; FDG: `dexcli visualize src/expense-claim-flow.ts --schema-version 2.0 --json --out build/fdg/expense-claim --typescript-compiler <TypeScript 5 package dir>` (valid, no diagnostics).

Assumptions: see the handoff message.
