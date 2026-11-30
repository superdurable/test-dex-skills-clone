# Translation workflow — incomplete

This is a partial implementation, not a working account scheduler. Do not use it to submit customer documents: it does not enforce the account limits or guarantee durable admission.

`src/translation.ts` contains a separately identified Dex Flow and a fixed-result vendor function. A failed vendor step enters a durable retry wait; an operator can publish a retry while the Flow remains active. `src/controller.ts` provides start, retry, stop, and lookup methods for that Flow. The current vendor stub completes immediately; it does not model a multi-hour vendor operation.

Still required: durable submission Flows, stable customer-to-account assignment, bounded account queues, 25 active translations per account, admission idempotency, close/drain/reopen races, account counts, and a controller for those actions. In particular, direct starts through this partial controller bypass all account limits. The translation stub needs a real idempotent vendor API and long-running completion handling before production use.

Install with `npm ci` on Node 22 or 24, then run `npm run build`. The current host has Node 26, outside the SDK's supported versions. No Dex Server integration has been verified.
