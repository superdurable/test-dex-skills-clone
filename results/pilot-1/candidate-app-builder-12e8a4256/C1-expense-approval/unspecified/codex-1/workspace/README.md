# Expense claims with Dex

Use Node 24 LTS, `@superdurable/dex` 1.45.16 and dexcli 1.47.20. Amounts are integer US cents, so $500 is `50000`. Claim numbers must be unique and never reused.

```sh
npm ci
npm run build
npm run visualize
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions
```

Use the controller from a trusted Node process. It starts a Worker and Client, and stays alive to process Steps and decisions:

```js
import { createController } from './dist/controller.js';
const c = await createController('127.0.0.1:8801');
await c.start({ claimNumber: 'E-100', employee: 'alice', manager: 'bob',
  financeDirector: 'dana', amountCents: 60000, description: 'Travel' });
console.log(await c.read('E-100'));
console.log(await c.decide('E-100', { actor: 'bob', role: 'manager',
  outcome: 'approved', comment: 'Approved' }));
// After escalation use role: 'financeDirector' and actor: 'dana'.
await c.close();
```

`start` uses the full input as its request identity; an identical retry attaches to the same claim, while a different submission with the same claim number conflicts. `decide` returns `accepted: false` when the caller is no longer eligible or another decision has already won. A lock conflict is retried; if contention persists, the caller gets an error and can retry. If a response is lost, read the recorded decision before retrying. `read` returns the committed claim, status, decision and payment number; a missing claim produces Dex's not-found error. A just-started or just-accepted payment may still show `approved` while payroll runs.

The controller is a trusted integration boundary, not an authentication system: the embedding application must derive `actor` and role from authenticated identity and authorize submissions and reads. Do not accept those values unverified from a client. The finance director is supplied on submission as a fixed stand-in for an organization directory.

`reimburse` is deliberately a fixed-result function. A real payroll adapter must honor the supplied stable reference across timeouts, worker restarts and retries, return the same payment number on a repeated reference, enforce the supplied abort signal, and distinguish retryable from permanent failures. Without that provider guarantee exactly-once payment cannot be promised. The sample retries in a heartbeat loop through long outages; each execution has a 24-hour bound and Dex retries interrupted executions for up to seven days, after which operator recovery is needed. Retain Dex runs for as long as claim lookup and unique-number protection are required. No external system is called.

## Design

One `ExpenseClaimFlow` owns each claim. Its ID is a SHA-256-derived claim number, with a disallow-reuse policy; start state is committed atomically as initial Attributes. `RouteClaim` routes at the inclusive $500 threshold. `EscalateClaim` uses a durable timer measured from Flow start; its Execute and the decision RPC share the status lock. The RPC checks the deadline too, so a delayed escalation Worker cannot admit a late manager decision. When a timer is manually skipped, it escalates immediately. The director has no deadline. A successful decision records its actor, role, outcome and optional comment in the same commit as its status and payment movement. Rejection stays open for durable reads and explicit rejection of further actions. No Channels, maps, streams, SubFlows, external database, or connectors are needed.

`PayClaim` is its own synchronous recovery boundary. It uses the claim number as a stable payroll reference and records the returned number and paid status together. If a call times out after payment, repeating that reference must return the existing payment. A single claim's decision state is the shared lock; the payment call does not hold it. The SDK defaults apply to short methods; the payment method explicitly specifies timeout, heartbeat and retry policy. Flow and Step names, schema keys, and codecs are durable contracts and must remain compatible with running claims. Nearest examples: Dex TypeScript RPC and money-transfer examples; this design replaces their sample operation with a locked decision and idempotent payroll effect.

Runtime verification covered simultaneous decisions, the automatic approval boundary, and a manually fired escalation followed by a rejected manager action and accepted director action. It did not simulate a paid-then-timeout response, a multi-hour payroll outage, or a worker crash; those guarantees depend on the eventual payroll adapter and should be tested against it.
