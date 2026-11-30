# Translation service

Each submission starts a durable, top-level Translation Flow. The customer sees an
`S-…` submission number as soon as Dex accepts the start. Operators use the
corresponding `T-…` translation number. An admission Step offers the document to
its assigned Account Flow, using a Dex Timer to try again on refusal. Each of
the four Account Flows owns its FIFO and active leases. Account state transitions
serialize on one Attribute lock. Each lease tracks the specific translation run
that it authorizes and persists until that run settles.

The account schedules up to 25 leases and keeps up to 500 waiting jobs. Closing
freezes the waiting list and drains existing leases. The closed Account Flow
keeps its queue in Dex and has no active work. A submission created after the
close request can reopen the account once the drain is complete. Earlier
submissions can still retry admission but cannot reopen the account by themselves.
The assignment uses a fixed hash of the customer ID across `account-1` through
`account-4`. Keep those account identities and the hash stable across deployments.
The close cutoff compares the worker's clock with the Dex run start time, so
those clocks are assumed to be synchronized.

The translation calls the vendor under its translation number, including on
transport replay and operator retry. A stop before authorization removes the
job from the queue. A stop after authorization records the intent and lets any
in-flight call settle before releasing its slot. The vendor exposes a synchronous
call and has no cancellation operation. A vendor result received after a stop
request is retained for inspection. An ambiguous failure retains the lease for
the vendor's six-hour bound before a failed or stopped run becomes terminal.

## Install and run

Use Rust 1.97 or later and a running Dex Server. The lockfile pins the
released Rust SDK and blob-cache packages at 1.45.8. Development verification
uses `dexcli` 1.48.1.

```sh
cargo install --path . --locked
export DEX_SERVER_ADDRESS=127.0.0.1:8801
export DEX_TEST_SERVICES_URL='<provided vendor base URL>'
translation-service worker
```

The worker initializes the four account records. Run the controller commands
in another terminal against the same Dex address. Only the worker requires
the vendor URL. The controller prints JSON.

```sh
translation-service submit customer-42 contract.pdf de
translation-service submission S-…
translation-service translation T-…
translation-service stop-translation T-…
translation-service retry-translation T-…
translation-service accounts
translation-service account account-1
translation-service close-account account-1
```

Use the numbers returned by `submit`. To reopen an account, submit a new
document for a customer assigned to that account. A deliberate operator retry
also counts as a new offer for reopening and uses the original vendor
reference. If that reference already succeeded, the vendor returns its original
result. Failed and stopped runs remain available for lookup and retry for the
retention period configured in Dex.

The account's `running` count covers leases from reservation through terminal
status reconciliation, including stopped calls that are still settling.
`waiting` counts the documents the account accepted into its queue. The
submission lookup shows `awaiting_admission` for a document retrying outside
that queue.

## Verify

```sh
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
cargo build --release --locked
dexcli visualize src/account.rs --language rust --flow AccountFlow --json --out -
dexcli visualize src/translation.rs --language rust --flow TranslationFlow --json --out -
```
