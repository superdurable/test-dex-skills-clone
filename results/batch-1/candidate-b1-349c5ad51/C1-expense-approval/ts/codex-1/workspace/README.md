# Expense claims

This is a minimal TypeScript Dex application. It uses one retained Flow per claim; no UI, external services, connector credentials, or external database are required. The controller is a library intended to be called by a trusted application.

Use Node 24, `npm ci`, `npm run build`, and `npm run visualize`. Start a local server with `dexcli dev --flow-rendering-dir definitions --zd-data-dir .dex-data --connectors-mcp=false`, then call `createController()` from `dist/controller.js`. The controller starts a registered Worker and provides `startClaim`, `decideClaim`, `getClaim`, and `close`. Amounts are positive integer US cents. A claim includes the finance director's identity, so the trusted caller supplies the director assigned to that claim.

```js
import { createController } from './dist/controller.js';
const app = await createController();
await app.startClaim({ claimNumber: 'C-1', employee: 'alice', manager: 'bob', financeDirector: 'dana', amountCents: 75000, description: 'Travel' });
// Once getClaim('C-1') shows awaitingManager:
const result = await app.decideClaim('C-1', { actor: 'bob', role: 'manager', outcome: 'approved', comment: 'OK' });
console.log(result, await app.getClaim('C-1'));
await app.close();
```

The first Step computes automatic approval. A manager decision or three-day durable Timer wakes one Step; the transition to director and decision RPC both take the same state lock. The RPC commits the decision and wakeup together and returns acceptance only for the winner. Once escalation commits, a manager is ineligible. Concurrent lock conflicts are retried briefly; a transport failure or exhausted contention must be reported as an unknown outcome, not as acceptance. A decision submitted before initialization returns a retryable rejection. After a decision is accepted the Flow pays in a separate Step. The state remains approved during payroll outages. Payroll retries for four-hour windows and starts another window when exhausted. The same reference is used on every attempt, including after a timeout or worker restart. Replace `payPayroll` with an abort-aware service that durably deduplicates this reference and returns the original payment number for repeated requests; the fixed function is only a stand-in and performs no payment. Claim numbers must be globally unique for the lifetime of payroll deduplication. Keep retained Dex runs and payroll references for the required business retention period.

The controller assumes a trusted caller: authenticate the caller outside this library, derive `actor` from that authentication, authorize claim submission and state reads, and protect direct access to the Dex server. Do not allow an untrusted user to choose their own actor or director. This sample does not implement authentication. Status is initially absent for the brief period before the first Step commits. Reads work for retained closed Flows. Request IDs hash all start facts; changing facts for an existing claim number is a conflict.
