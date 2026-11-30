# Expense claims

A TypeScript Dex Flow and in-process controller. Use Node 22 or 24 and `npm ci`. Amounts are integer US cents (`50000` means $500.00). Each claim needs a unique claim number, employee ID, manager ID, finance director ID, and description.

```sh
npm ci
npm run build
npm run visualize
# In a separate terminal:
dexcli dev --open=false --flow-rendering-dir .dex --zd-data-dir .dex/data
npm start
```

The controller is an importable API, not an HTTP server. `startApplication()` from `dist/main.js` starts a Worker and returns `{ controller, stop }`. Call `controller.startClaim(claim, requestId)`, `controller.decideClaim(claimNumber, {actor, role, outcome, comment?}, requestId)`, and `controller.getClaim(claimNumber)`. Use a unique request ID for each logical operation, and reuse it with identical input when retrying an uncertain result. `accepted: false` means that decision did not count; transient transport errors and unresolved lock contention are thrown, so retry with the same request ID. A successful start means Dex accepted the run; immediately after start the state may be undefined while its first Step is queued. Missing claims raise Dex's `FlowNotFoundError`. Reads use retained Dex Attributes; configure server retention to meet the required history period.

This example assumes the caller is a trusted boundary that authenticates the actor and authorizes reads and starts. The actor ID supplied to `decideClaim` must come from that boundary, not from an untrusted request. The Flow checks that the actor is the assigned manager or director. No authentication service or UI is included.

## Design

One Flow per claim, with a SHA-256-derived stable Flow ID and disallowed ID reuse. Submit records the claim and chooses automatic approval or manager review. The three-day deadline is measured from Dex's accepted start time. A durable timer escalates; both the timer's Execute and decision RPC lock the same state Attribute. The RPC also compares the deadline so a delayed timer cannot admit a late manager decision. The read reports director assignment once the deadline has passed even if a Worker has not yet processed the timer. The accepted decision and payment scheduling commit atomically, with other active review Steps canceled. The director wait has no deadline. No Channel messages or streams hold business state; one Attribute owns the complete current claim and decision. Retained closed runs remain readable. There are no SubFlows, external stores, or real connectors.

The payroll Step uses one stable reference derived from the Flow ID, a bounded attempt timeout, and retries with backoff. After a day of failed attempts, a recovery Step starts a fresh retry window, leaving the state approved while payroll is unavailable. A timeout after payment is safe only if the real payroll implementation durably deduplicates the reference and returns the same payment number on repeat. The included fixed function demonstrates the contract and makes no real payment; replace it only with an implementation that meets that contract and honors cancellation. The provider effect and recording its response cannot share a transaction, so this provider guarantee is essential. Open Flow and Step names and state meanings must remain compatible across deployments. Deploy replacement Workers before retiring old ones.

The SDK is pinned to released `@superdurable/dex` 1.45.16. `dexcli visualize` checks the source graph; it does not prove a payroll integration. The stub is deterministic and does not simulate outages. Live checks should include a lost payroll response, prolonged outage, deadline and decision races, Worker restart, and retention using a real Dex Server and an idempotent payroll fake.
