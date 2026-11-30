# Translation service (incomplete)

This is a partial Dex TypeScript implementation, not a deployable translation service. It implements a top-level `TranslationFlow` with a fixed-result vendor stub, a durable result, and a retry channel after exhausted execution retries. `openController` can start, read, retry, and stop that Flow by translation number. `npm install && npm run build` compiles it. Dex SDK 1.45.16 supports Node 22 or 24; use one of those versions.

The requested account and submission flows are **not implemented**. Do not use the controller to submit real documents: it bypasses all account limits and cannot promise delivery. In particular, the following remain necessary:

- A durable submission Flow assigns a stable account from a versioned four-account mapping, maintains the submission identity, and retries a refused offer indefinitely across restarts. It must reconcile ambiguous offers without double-enqueueing.
- A per-account intake Flow atomically enforces the 500 waiting limit and 25 running limit, reports both counts, and uses independent top-level TranslationFlow identities. Closing must stop new starts, return every queued offer for durable re-offer, wait for running translations, and handle the start-versus-close race. A later offer must safely start a new account run.
- Child completion and operator stops need reconciliation so that capacity is released exactly once, including when a translation is stopped without executing a callback. A vendor integration must provide idempotent submission and query uncertain outcomes, and handle cancellation of an already-running vendor operation.
- The controller needs the submission, intake close, and account-read operations, plus complete validation and error handling. Status during execution and failure needs durable representation.
- Runtime acceptance with a real Dex server, worker restart, concurrent admission, closure races, retries, and stopped children has not been performed.

The current stub returns immediately, so it does not model an hours-long vendor call. The design assumes that all documents for a customer use a fixed four-account hash mapping and that an intake close returns queued documents to their submission Flows; those choices need implementation before they can be relied upon.
