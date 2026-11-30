# Shelter adoption processes

This TypeScript project uses the released `@superdurable/dex` SDK (1.45.16). Use Node 22 or 24. The example was checked with dexcli 1.48.0 and its local server 0.1.37.

```
npm ci
npm run build
dexcli dev -open=false -connectors-mcp=false
```

In another terminal, start a worker with `npm start`. For an integration, import `startShelter` from `dist/main.js` and call its `controller` methods:

```js
import { startShelter } from './dist/main.js';
const app = await startShelter('127.0.0.1:8801');
const shelter = app.controller;
await shelter.startApplication({ applicationNumber: 'A-101', applicant: 'Alex', animal: 'Miso', visitNumber: 'V-101' });
await shelter.getApplication('A-101');
await shelter.requestVisitResult('V-101'); // visit team asks the fixed service
// Once getApplication reports counselor_review:
await shelter.decide('A-101', 'approved'); // or 'declined'
// Alternatively, before a counselor decision: await shelter.withdraw('A-101');
await app.close();
```

The controller also exposes `startVisit({visitNumber})`, `requestVisitResult(visitNumber)`, `getVisit(visitNumber)`, and `stopVisit(visitNumber)` for independently managed visits. A check invokes the stub service, which returns `pass`; `startShelter(address, async () => 'fail')` injects a fixed failure for a local scenario. Retries of a failed service call are performed by Dex's Step retry policy; requesting a result again queues another check while the visit is active. IDs must be unique across applications and visits. Repeating an identical start attaches to the same run; attempting to reuse a number with different input conflicts. Start and action calls acknowledge acceptance, not completion. Read state or wait for a Flow to finish before relying on the outcome. Errors, including requests made after closure, are returned to the caller.

The application Flow durably starts a separately identified home-visit Flow. Its initial state is recorded atomically with the start; all later state is owned by Dex. A visit waits for the team's result request and calls the stub service in its Step. The visit has a 21-day Flow timeout, including when nobody requests a result; the timeout handler records `timed_out` and sends a failure result to the application. A passed visit enters counselor review. A failed or timed-out visit declines the application.

Withdrawal is queued even while the application is starting. The application handles queued withdrawal before final completion: the decision uses Dex's atomic completion-if-withdrawals-empty operation. A withdrawal accepted before that completion wins; a request arriving after the decision has committed is rejected because the Flow is closed. Concurrent operations are ordered by their durable acceptance/commit, not by client clock timestamps. The withdrawal path stops the visit and waits for its terminal state before reporting `withdrawn`; `stoppedVisitNumber` is populated only if the visit was terminated or cancelled. If the visit had already completed, that field is absent. The `withdrawing` state indicates cleanup is still in progress. Terminal state remains available through the controller's attribute read for as long as the server retains the Flow.

These methods are a minimal trusted controller, not a public API: a deployment must enforce staff/applicant authorization at its own boundary. The stub does not send a visitor and has no real provider side effects. For a real visit provider, stopping the Dex job alone cannot retract an already dispatched visitor; integrate an idempotent cancellation operation and confirm it before marking withdrawal complete.

To run the real-server integration journeys, start `dexcli dev -open=false -connectors-mcp=false -dex-port 18801 -web-port 18802`, then run `npm run build && node test/integration.mjs`. They cover a passed visit and approval, withdrawal of an active visit, and a failed visit. The 21-day duration is not shortened in code. The deadline handler and precise concurrent races need further integration testing against a test server with its Flow timeout timer skipped.
