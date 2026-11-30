# Expense claims with Dex

This TypeScript application uses one durable `ExpenseClaimFlow` per claim and a small in-process controller. It calls no real external services. Amounts are positive integer US cents; $500 is `50000`. Node 22 or 24 is required by the released SDK. The project pins `@superdurable/dex` 1.45.16.

## Run

```sh
npm ci
npm run build
npm run visualize
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions --zd-data-dir .dex-data
```

Use the Dex Server address printed by `dexcli dev` (the default is `127.0.0.1:8801`). The controller starts a Worker and waits for registration. For example, in another terminal:

```js
import { createController } from './dist/controller.js';
const claims = await createController('127.0.0.1:8801');
try {
  await claims.start({ claimNumber: 'E-101', employee: 'alice', manager: 'morgan', financeDirector: 'frank', amountCents: 65000, description: 'Travel' });
  // Wait for the claim to reach awaiting-manager before calling decide.
  console.log(await claims.read('E-101'));
  console.log(await claims.decide('E-101', { actor: 'morgan', role: 'manager', outcome: 'approved', comment: 'OK' }, 'decision-E-101-1'));
  console.log(await claims.read('E-101'));
} finally { await claims.close(); }
```

`decide` supports both `approved` and `rejected` for either `manager` or `finance-director`. Use a unique stable request ID for each action and reuse it when retrying that action. It returns `accepted: false` for a stale or unauthorized decision. Immediately after start, the state can be undefined until the first Step commits; a decision made then is not accepted and may be retried. Reads return the current claim, decision, status, and payment number. Retained closed runs remain readable until purged.

## Design and boundaries

The Flow ID is a hash of the claim number; start request identity hashes all claim facts, and reuse is disallowed. A repeated identical start attaches to the same run; a different claim with the same number conflicts. The initial Step records the facts and applies the threshold. Above the threshold a single wait races a three-day durable Timer against the manager decision. The escalation Step and decision RPC lock the same state Attribute. The first committed decision is recorded atomically with its notification; competitors see the new state and are rejected. Once escalation commits only the named finance director may decide, without a deadline. The director and manager use separate Channels, each with one consumer. Decisions record their role and optional comment. Dex stores the single current state Attribute; no separate database is needed.

The reimbursement Step uses a stable reference derived from the Flow ID. It retries calls with a bounded per-call timeout, heartbeats, and a 10-second pause while the provider is unavailable; a timed-out call may already have paid. The payroll provider must implement durable idempotency for that reference and return the same payment number on repeats. A confirmed number and `paid` state commit together. The supplied `fixedPayroll` is a deterministic stand-in, not a persistent payroll service. Step attempts can run for 24 hours, with a one-year retry budget for interrupted attempts; a prolonged infrastructure failure beyond that budget requires operator recovery. Keep the Flow's names and persisted schema compatible when deploying new Workers.

The controller is an in-process example and trusts its caller to supply an authenticated actor. A deployed ingress must derive `actor` from its authenticated identity rather than trust user input, enforce permission to submit and read claims, and protect Dex itself. The Flow checks the actor against the manager or finance director recorded in the claim. Use a reliable directory for those identities in a real deployment. No UI or live payroll integration is included.
