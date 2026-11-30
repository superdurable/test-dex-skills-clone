# Expense claims on Dex (TypeScript)

- `src/claim-flow.ts` – `ExpenseClaimFlow` (process), `src/services.ts` – fixed-result payroll stub
- `src/controller.ts` – start, manager/finance decisions, payment retry, state read
- `src/app.ts` – Worker + Client wiring; `src/main.ts` – demo

Run: `dexcli dev`, then `DEX_SERVER_ADDRESS=<printed server address> npm start`. Type check: `npm run check`.
Amounts are integer US cents (50,000 = the 500 USD auto-approval limit).
