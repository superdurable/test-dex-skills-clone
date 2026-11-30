# Expense claims with Dex

One `ExpenseClaim` Flow owns each claim. The controller starts it with an initial Attribute, submits manager or director decisions through a locked RPC, and reads that Attribute even after the Flow completes. Amounts use integer US cents. The start request ID identifies one immutable submission; use a different request ID for a different submission, and never reuse a claim number. Decision request IDs likewise identify one immutable action and must be unique within the claim. Retry an uncertain call with the same ID and payload.

Claims up to $500 start approved. Other claims wait for their manager for three days from the Dex Flow start time, then the durable timer moves them to the director. The decision RPC also checks the deadline so a delayed timer cannot accept a late manager decision. Both the timer's state transition and the decision RPC lock the same Attribute. A competing caller receives `accepted: false` once a decision has won; brief lock conflicts are retried, and persistent contention reports a retryable error. After a decision is accepted, only approval schedules payroll. The director wait has no deadline.

Payroll runs in its own durable Step, with a stable `expense:<claim number>` idempotency reference on every attempt. Retries have bounded attempts in time, then a recovery Step starts another retry window, allowing an outage longer than a window. A real payroll implementation must persistently deduplicate references and return the original payment number on repeated requests, including after timeouts. `src/main.ts` contains a fixed-result substitute, not a real payroll connection. Payment is only marked paid after payroll returns its payment number.

## Run

Use Node 22 or 24 and a compatible Dex Server (the example defaults to `127.0.0.1:8801`, the `dexcli dev` default):

```sh
npm ci
npm run build
dexcli dev --open=false --connectors-mcp=false
```

In another process, import `startApplication` from `dist/main.js`. It starts a Worker and returns the controller and a `stop` function. For example:

```js
import { startApplication } from './dist/main.js';
const app = await startApplication();
try {
  const c = app.controller;
  await c.startClaim({ claimNumber: 'C-100', employee: 'alice', manager: 'bob',
    financeDirector: 'dana', amountCents: 60000, description: 'Travel' }, 'submit-C-100');
  console.log(await c.getClaim('C-100'));
  console.log(await c.decideClaim('C-100', { requestId: 'decision-C-100-1',
    actor: 'bob', role: 'manager', outcome: 'approved', comment: 'OK' }));
  console.log(await c.getClaim('C-100'));
} finally { await app.stop(); }
```

Use `outcome: 'rejected'` to reject; after escalation use `role: 'financeDirector'` and the director's actor ID. `getClaim` returns the complete current state, including the payment number when paid. Since payment is asynchronous, an accepted approval may initially read as `approved`.

The controller is a library boundary, not an authentication server. A host must authenticate the caller and pass its verified actor ID; arbitrary client-supplied IDs are not authorization. It must also ensure reasonably synchronized Worker clocks for the deadline check. The sample has no real provider, UI, or deployed service. Retain Dex Flow state for as long as claims must be readable, and keep claim numbers and payroll references unique for that entire period.
