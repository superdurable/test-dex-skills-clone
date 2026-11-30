# Expense claims on Dex (TypeScript)

TypeScript, `@superdurable/dex` 1.45.16, `dexcli` 1.48.0-dev, Server 0.1.37 (from `dexcli dev`).

- `src/expense-claim-flow.ts`: the `ExpenseClaimFlow` process, with its Steps, state and `decideClaim` RPC.
- `src/payroll.ts`: fixed-result payroll stand-in (idempotent by reference).
- `src/controller.ts`: minimal controller: `submitClaim`, `decideAsManager`, `decideAsFinanceDirector`, `retryStalledReimbursement`, `getClaimState`.
- `src/application.ts`, `src/registry.ts`, `src/main.ts`: wiring and a demo run.

Commands: `npm run build`, `npm run visualize`, `npm run demo`, `npm run test:integ`.
The last two need a Dex Server: `dexcli dev`, then set `DEX_FLOW_SERVICE_ADDRESS` to the address it prints.
