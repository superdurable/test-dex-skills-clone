# Expense claims on Dex (TypeScript)

- `src/expense-claim-flow.ts` – the `ExpenseClaimFlow` process (one Flow per claim, ID `expense-claim-<claimNumber>`).
- `src/payroll.ts` – payroll service stand-in returning a fixed payment number.
- `src/controller.ts` – `submitClaim`, `managerDecide`, `financeDirectorDecide`, `getClaimState`.
- `src/main.ts` – wiring (Registry, Worker, Client) and a demo; `src/e2e.ts` – checks against a real Dex Server.

Run: `npm install && npm run build`, start `dexcli dev`, then `node dist/main.js <server address>` or `node dist/e2e.js <server address>`.
Graph check: `dexcli visualize src/expense-claim-flow.ts -typescript-compiler <dir of typescript@5>` (the analyzer needs the JS compiler API; TypeScript 7 has none).

Behaviour
- ≤ 500 USD: the first Step approves; > 500: manager decides within 3 days (durable Timer raced with the decision), then the finance director with no deadline.
- Decisions go through the `decideClaim` RPC, which holds the claim-status lock: the first valid decision is recorded, any other gets `accepted: false` with a reason (`not-your-turn`, `not-authorized`, `already-decided`). After escalation a manager decision is `not-your-turn`.
- Reimbursement uses the stable payroll reference `expense-claim-<flowId>`; attempts have a 30 s timeout and retry with backoff for up to 30 days, so a timeout after payment or hours of downtime never double-pays.
- State (`getClaimState`): status (`submitted`/`awaiting-decision`/`approved`/`rejected`/`paid`), who must decide, the counted decision with its source (manager, finance-director, automatic), and the payroll payment number.
