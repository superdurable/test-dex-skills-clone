# Expense claims

One `ExpenseClaimFlow` owns each claim. Amounts are integer US cents; $500.00 is 50000. The first Step determines automatic approval. For larger claims, a durable three-day Timer races the manager's decision. Its execution and the decision RPC share a state lock: a committed manager decision wins if it has already been accepted; otherwise the Timer moves the claim to the director. The director then has no deadline. The locked RPC checks the current role and actor, records the decision and publishes the wake-up atomically. Concurrent losing decisions return `not accepted`. An RPC lock conflict is retried by the controller; a failure to obtain the lock is an error, not a false acceptance.

Approved claims are paid by a separate Step. Each call uses `expense:<flow ID>` as its stable payroll reference. The adapter must enforce idempotency for that reference, return the original payment number on repeated calls, and honor its abort signal. The Step heartbeats and retries after uncertain results or outages; a failed or interrupted attempt routes back to payment. Status remains `approved` until a successful response is committed. The included `fixedPayroll` returns a deterministic payment number and calls no service.

## Run

Use Node 22 or 24, npm, and a compatible Dex CLI/server. In one terminal run `dexcli dev -open=false -connectors-mcp=false`. In another run `npm ci` and `npm run build`. The controller connects to `127.0.0.1:8801` by default:

```js
import { startController } from './dist/controller.js';
const app = await startController();
try {
  await app.submit({claimNumber:'C-42', employee:'employee-1', manager:'manager-1', financeDirector:'director-1', amountCents:75000, description:'Travel'}, 'submit-C-42');
  // After status becomes awaiting_manager:
  console.log(await app.decide('C-42', {actor:'manager-1', role:'manager', approved:true, comment:'Approved'}));
  console.log(await app.read('C-42'));
} finally { await app.close(); }
```

`submit` returns the Flow ID on acceptance, before initialization executes. `read` can therefore initially return `undefined`; repeat after initialization. `decide` returns `accepted` only when the decision was committed, and `not accepted` when the role, actor, or current state does not permit it. Once initialized, state includes the claim, status, decision if any, and payment number once paid. Read uses retained Dex Attributes even after completion. A claim number is a permanent unique identity; retry the same logical submission with the same request ID and identical input. A different request ID for the same claim is a conflict. Retain completed runs for as long as claim state must remain available.

This is a minimal in-process controller, not an authentication boundary. An integrating server must authenticate callers, supply the verified actor identity and finance director assignment, and authorize reads and submissions; the `actor` field alone is not proof of identity. Do not expose this controller directly to untrusted callers. Any ambiguous RPC transport failure must be surfaced as unknown and reconciled with `read`; it is not an affirmative decision response.
