# Expense claims on Dex (TypeScript)

Node 22 or 24 (the SDK does not support 26). SDK `@superdurable/dex` 1.45.16, `dexcli` 1.47.20.

- `src/expense-claim-flow.ts` – `ExpenseClaimFlow`, one Flow per claim (Flow ID `expense-claim-<claimNumber>`).
- `src/controller.ts` – `ExpenseClaimController`: `submitClaim`, `decideAsManager`, `decideAsFinanceDirector`, `getClaimState`.
- `src/payroll.ts` – payroll interface plus a fixed-result stand-in. `src/main.ts` wires Worker, Client, controller.
- `test/e2e.ts` – real-server test (payroll outage, timeout after paying, concurrent decisions, escalation).

Design
- ≤ 500 USD: approved automatically. Otherwise `AwaitManagerDecision` waits on a channel or a 3-day Timer; on the Timer the status moves (under the status lock) to `awaiting-finance-director`, which waits with no deadline.
- `decideClaim` RPC holds the `claim-status` lock and accepts only when the status matches the caller's role (and the manager is the claim's manager). Exactly one decision wins; others get `accepted: false` with a reason, as do manager decisions after escalation.
- `PayClaim` calls payroll with reference `expense-claim-<claimNumber>` on every attempt, per-attempt timeout 30 s, backoff up to 10 min for 7 days, then `RetryPayment` opens another window. The payment number is stored only after payroll answers; a status of `paid` means it was recorded.
- State: `getClaimState` reads attributes (works after the Flow closes): status `awaiting-manager | awaiting-finance-director | approved | rejected | paid`, who must decide, the decision (role, person, comment), payment number.

Run: `dexcli dev` (keep stdin open), then `DEX_SERVER=127.0.0.1:8801 npm run test:e2e`.
FDG check: `dexcli visualize src/expense-claim-flow.ts --language typescript --schema-version 2.0 --lint app --json --typescript-compiler <dir of typescript 5>` (TS 7 has no `main`; use a TS 5 package dir).
