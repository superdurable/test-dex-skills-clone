# Expense claims with Dex

This TypeScript application uses one Dex Flow per claim and a programmatic controller. It uses `@superdurable/dex` 1.45.16, Dex CLI 1.47.20, and Node 24. There is no UI or real service integration. Amounts are positive integer US cents: 500 USD is `50000`.

## Run

```sh
npm ci
npm run check
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions --zd-data-dir .dex-data
```

Pass the printed Dex Server address to the controller. A host process must stay alive to run the Worker. For example, after `npm run build`, use from an ES module:

```js
import { createController } from './dist/controller.js';
const claims = await createController('127.0.0.1:8801');
await claims.start({claimNumber:'E-1', employee:'alice', manager:'bob', financeDirector:'dana', amountCents:75000, description:'Travel'});
// Read until the claim is initialized; start only acknowledges admission.
console.log(await claims.read('E-1'));
console.log(await claims.decide('E-1', {actor:'bob', source:'manager', outcome:'approved', comment:'OK'}, 'unique-decision-request-1'));
console.log(await claims.read('E-1'));
// On process shutdown: await claims.close();
```

Call `decide` with source `finance_director` and the director's actor ID after escalation. It returns `accepted: false` if the actor is ineligible, the claim has already been decided, or the run has closed. A caller must use a unique request ID per decision and reuse it only when retrying that exact decision. A transport timeout can leave the result unknown; retry with the same ID. Lock conflicts are retried for a short bounded interval and other errors are surfaced. `read` returns `undefined` briefly before initialization and reads retained state after completion. State includes the claim, current status, decision, and payment number when paid.

## Design and boundaries

The Flow owns the status and decision. Registration applies the threshold. A durable three-day timer races the manager decision channel; the director's wait has no timer. The decision RPC and escalation Execute share an Attribute lock. An accepted decision changes the state atomically with its signal; concurrent or late decisions cannot replace it. The manager deadline is measured from the start of the manager wait. The director's identity is supplied as a claim fact. This sample trusts the controller's caller to provide authenticated actor identities and correct employee/manager/director relationships; a production host must authenticate and derive these facts at its trusted boundary. This is a local controller, not an authorization service.

The payroll Step retries with the same `expense:<claim number>` reference, including after a timeout or Worker restart. Exactly-once payment depends on the real payroll service durably honoring that reference and returning the same payment number on repeated calls. Its adapter must honor the abort signal and use a bounded call; the supplied fixed function immediately returns a fixed payment number and does not call a service. During outages the claim stays approved, with the payment Step retrying and heartbeating. Execute attempts are bounded to 24 hours and Dex retries over a 10-year budget; exhausted retries require operator recovery. This sample has no provider-specific error classification or real credentials.

Claim numbers must be unique and immutable. The Flow ID is a hash of the claim number, reuse is disallowed, and the start request ID hashes every claim field. Identical start retries attach to the same run; a different claim with the same number conflicts. Flow Attributes are the authoritative store; retain runs for as long as historical claim reads are required. No connectors are needed for the requested fixed service function.
