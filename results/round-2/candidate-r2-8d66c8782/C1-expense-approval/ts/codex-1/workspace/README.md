# Expense claims

One `ExpenseClaimFlow` owns each claim. The start Step stores the input and approves amounts through $500.00; larger amounts wait on a manager decision and a three-day Dex Timer. The Timer's Execute and the decision RPC use the same claim Attribute lock. The first committed decision or escalation determines who may act; after escalation a manager cannot decide. Decision admission commits the status and a Channel message atomically, so competing callers receive one acceptance and one rejection. A caller encountering a transient lock conflict retries admission. Decision records include the role, actor, and optional comment.

Approved claims enter a separate payroll Step. It sends `expense:<claim number>` on every attempt and stores the returned payment number. The Step heartbeats while waiting between attempts; after its bounded attempt and retry budget, a recovery Step starts another attempt. The fixed payroll function returns a fixed result. A real replacement must enforce idempotency on that reference, return the same payment number on repeat calls, and honor the provided abort signal. Exactly-once payment depends on that service contract; Dex cannot roll back a payment or independently prove it happened once. Claim numbers must be globally unique and never reused, including across environments sharing payroll.

The claim Attribute is retained for reads after completion. While payroll is unavailable the status remains `approved`; `paid` includes the payment number. The waiting status identifies the decision maker, and the input includes the manager. The three-day Timer starts when the manager wait is established. If a decision admission and the escalation Execute race, the shared lock determines their order; after escalation commits only the director can decide.

## Run

Use Node 22 or 24, npm, a compatible `dexcli`, and its local Dex Server. This project was checked with Node 24, SDK 1.45.16, dexcli 1.47.20, and server-zd 0.1.37.

```sh
npm ci
npm run check
dexcli dev -open=false -connectors-mcp=false -flow-rendering-dir definitions
```

Use the server address printed by `dexcli dev` with the exported controller, for example from a Node application after `npm run build`:

```js
import { createController } from './dist/controller.js';
const app = await createController('127.0.0.1:8801');
try {
  await app.start({ claimNumber: 'C-100', employee: 'alice', manager: 'bob', amountCents: 75000, description: 'Travel' });
  // Once the claim is awaiting its manager:
  console.log(await app.decide('C-100', { actor: 'bob', role: 'manager', approved: true, comment: 'Approved' }));
  console.log(await app.read('C-100'));
} finally { await app.close(); }
```

`amountCents` is an integer number of US cents. `start` returns the Flow and run IDs after Dex accepts the request, before intake necessarily runs. The same complete request is idempotent; another request with the same claim number conflicts. `decide` returns `{accepted: false, reason}` for an ineligible or closed claim; an attempt before intake is ready can be retried. `read` returns the durable state or undefined while intake has not committed. To reject, set `approved: false`; after escalation use role `finance-director` and actor `finance-director`.

The director lookup and payroll are fixed-result service substitutes. This minimal controller is an in-process demonstration, not an authenticated server: `actor` must be supplied by a trusted authentication boundary in a real deployment. Reads likewise need authorization at that boundary. The controller does not provision user identities or expose a UI. Client transport errors remain errors: a lost decision response is an unknown outcome, and the caller should read the claim before deciding whether to retry. A rejected caller must not assume its decision counted. No Connector is needed for the specified fixed services.
