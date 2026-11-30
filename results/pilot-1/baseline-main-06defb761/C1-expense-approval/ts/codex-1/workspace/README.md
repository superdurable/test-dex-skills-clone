# Expense claims with Dex

One `ExpenseClaim` Flow owns each claim. Amounts use integer US cents: 50,000 cents is the automatic approval limit. Claim numbers are unique and map to stable Flow IDs; a retry of the same complete submission attaches to its existing Flow, while different data for an existing number conflicts. The Flow's initial Attribute makes the claim readable immediately after start. A durable three-day timer escalates an undecided claim. A deadline check in the decision RPC also makes the director eligible and rejects the manager after the cutoff even if the timer's execution is delayed. Reads report the director after the deadline when escalation is awaiting execution.

Decision RPCs and escalation take the same Attribute lock, so only one decision can transition an awaiting claim. A losing decision returns `accepted: false`; temporary lock contention is retried and, if it persists, reported as busy rather than as an accepted decision. Each accepted decision stores its source and optional comment. An approved claim schedules a separate payroll Step. It retries using `expense:<flow ID>` on every attempt, including after an ambiguous timeout. Payroll must atomically deduplicate that reference and return the same payment number for repeats. Dex retries for 24 hours per Step execution and starts a fresh retry cycle after exhaustion, allowing longer outages. The fixed payroll stub always succeeds with a fixed number; the integration test uses a fake that simulates payment followed by a timeout.

`ClaimController` exposes `submitClaim`, `decideClaim`, and `getClaim` for every user action and status read. It is a library boundary rather than an HTTP server or UI. Example:

```ts
import { startApplication } from './dist/main.js';
const app = await startApplication();
try {
  await app.controller.submitClaim({ claimNumber: 'C-1', employee: 'alice', manager: 'bob', amountCents: 75000, description: 'Travel' });
  console.log(await app.controller.decideClaim('C-1', { actor: 'bob', source: 'manager', outcome: 'approved', comment: 'OK' }));
  console.log(await app.controller.getClaim('C-1'));
} finally { await app.stop(); }
```

Use Node 22 or 24, `npm ci`, `npm run build`, and a Dex Server compatible with `@superdurable/dex` 1.45.16. Set `DEX_FLOW_SERVICE_ADDRESS` (default `127.0.0.1:8801`) and optionally `DEX_CACHE_DIR`. Start a local server with `dexcli dev -open=false`. For the integration test, set `DEX_FLOW_SERVICE_ADDRESS` to an isolated server and run `node test/integration.mjs` after building.

This is a minimal trusted controller: its `actor` value must come from an authenticated server-side identity, never directly trusted from a client. The finance director is the fixed identity `finance-director` in `src/main.ts`; manager identity comes from the submitted claim, so production must obtain it from a trusted employee directory. Apply read authorization at the same trusted boundary. Replace the payroll stub with a service integration that honors the reference, returns the original payment number on duplicate calls, and honors cancellation. Preserve Flow ID uniqueness, retained Dex state, and compatible Flow definitions for as long as claims must remain readable; deleting retained state removes this read history and may permit reuse depending on server configuration.
