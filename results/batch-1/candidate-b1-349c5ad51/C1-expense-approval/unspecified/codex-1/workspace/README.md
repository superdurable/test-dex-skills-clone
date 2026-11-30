# Expense claims with Dex

This is a TypeScript Dex Flow and an in-process controller. It uses the released `@superdurable/dex` 1.45.16; use Node 22 or 24. `dexcli` 1.48.0 and local server-zd 0.1.37 were used for verification. Amounts are integer US cents. Claim numbers must be unique and never reused.

## Run

```sh
npm ci
npm run build
dexcli dev --open=false --connectors-mcp=false
```

In another process, import `startApplication` from `dist/index.js`, then call `startApplication('127.0.0.1:8801')`. It returns `controller`, `client`, `flow`, and an async `close()`; call `close()` on shutdown. No HTTP endpoint or UI is supplied.

```js
const { controller, close } = await startApplication('127.0.0.1:8801');
const started = await controller.start({
  claimNumber: 'C-100', employee: 'employee-id', manager: 'manager-id',
  financeDirector: 'director-id', amountCents: 55000, description: 'Travel'
});
// Initialization is asynchronous; read can return undefined immediately after start.
await controller.read('C-100');
await controller.decide('C-100', { actor: 'manager-id', source: 'manager', approved: true, comment: 'OK' });
await close();
```

For a claim waiting on the director, use `source: 'finance_director'` and the director's actor ID. `decide` returns `{accepted: true}` only for a committed decision; otherwise it returns `{accepted: false, reason}` or throws on a service error. A decision immediately after start may be refused while initialization is pending. A read returns the stored claim, status (`manager`, `finance_director`, `approved`, `rejected`, or `paid`), decision and payment number when present. Starts with identical input attach to the existing run; different input with the same claim number conflicts.

The controller is an in-process integration boundary: its caller must authenticate employees and pass the verified actor identity, not a value trusted from a client. Submission authorization and read access control likewise belong at that boundary. The fixed `reimburse` function is a stand-in; a production implementation must enforce caller-provided reference idempotency across retries, honor the abort signal and return the original payment number for repeated references. The Flow retries failures within a long-running, heartbeating payment Step and reuses the same reference after timeout or worker failure. Actual exactly-once payment depends on the payroll service honoring that contract.

## Design and known limitation

One Flow owns one claim. Initialize applies the $500 threshold. The manager wait races a durable three-day Timer with a decision Channel. A single Attribute stores the claim and state; the decision RPC and escalation Execute use the same Attribute lock. Accepted decisions update state and publish a wake-up atomically; the payroll Step is a separate durable effect boundary. Retained terminal Attributes support reads after completion. A director wait has no Timer. No external store or SubFlows are used.

**Deadline edge case:** the current implementation serializes decisions against the escalation commit, not against the instant the Timer fires. If a manager decision commits after the Timer has fired but before the escalation Execute acquires the lock, it can still be accepted. Thus this implementation does not fully meet the strict three-day deadline requirement. Fixing it requires a durable decision acknowledgement protocol in which the Timer/decision race chooses the winner before the caller is told acceptance, including correlation and handling concurrent submissions. Do not deploy this implementation for a strict deadline until that is implemented and tested.

`npm run build` checks TypeScript. `dexcli visualize src/claim.ts --json --out /tmp/expense-fdg` renders the graph. `node verify.mjs` exercises a concurrent manager race and an escalation using Dex's Timer skip against a running local server. The fixed payroll service does not simulate an outage or a timeout after payment, so those scenarios and worker recovery remain unverified.
