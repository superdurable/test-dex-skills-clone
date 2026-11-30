# Translation service (incomplete)

This repository is a **partial implementation**, not a runnable service. It
contains an experimental Dex `AccountFlow` with bounded FIFO admission and
locked account state, using released `dex-sdk` 1.45.8. `cargo check` builds the
library. It has not been tested against a Dex Server.

Do not use this implementation for submissions. In particular, closing an
account clears its waiting IDs; until independently durable submission flows
exist and re-offer those IDs, this loses queued work. The running-slot state
also has no reconciliation for stopped or failed jobs. The account remains an
open entity rather than shutting down. There is no translation flow, vendor
stub, worker, controller, customer routing, or restart verification yet.

## Intended completion

* Start one durable submission flow per request and immediately return its
  stable number. Derive the account from a versioned, stable customer hash
  over a fixed ordered set of four accounts; changing that set remaps customers.
* Have the submission flow durably retry an idempotent offer when capacity is
  exhausted, the intake is draining, or an account run is closing. Reconcile
  ambiguous RPC outcomes by stable submission ID. Queued requests removed on
  close must remain owned by their submission flows and be re-offered.
* Start each independently addressable translation as a top-level flow with a
  stable translation number and request ID. Reconcile its terminal state,
  including externally stopped flows, before releasing its account slot.
* Use a fixed-result vendor function in the translation Execute step, with a
  stable idempotency identity; implement operator retry and stop as durable
  actions. Provide a controller for submission, account close, job retry and
  stop, and account/job reads.
* Exercise the completed process with a real local Dex Server, including
  concurrent admission, the 25/500 bounds, close/drain/reopen, retries, and
  server/worker restart. Validate the SDK and server versions and graph support.

Assumptions to confirm in a finished implementation: customer affinity uses a
fixed versioned mapping; documents rejected during drain remain pending and
may be admitted after the account is reopened; vendor results are deterministic
stubs. The sample stores document IDs, not document contents.
