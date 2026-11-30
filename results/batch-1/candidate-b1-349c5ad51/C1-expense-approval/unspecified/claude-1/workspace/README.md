# Expense claims on Dex (TypeScript, SDK 1.45.16)

- `src/expense-claim-flow.ts` – the Flow (one Flow per claim, Flow ID = claim number).
- `src/controller.ts` – minimal controller: `submitClaim`, `decideAsManager`, `decideAsFinanceDirector`, `requestPaymentRetry`, `getClaim` (+ `skipManagerDeadline` for operators/tests).
- `src/services.ts` – fixed-result payroll stand-in. `src/main.ts` – Worker/Client wiring.

Commands: `npm run typecheck`, `npm run visualize` (must report `valid: true`), `dexcli dev` then `npm start`,
`DEX_FLOW_SERVICE_ADDRESS=<dev server> npm run test:integ`.
