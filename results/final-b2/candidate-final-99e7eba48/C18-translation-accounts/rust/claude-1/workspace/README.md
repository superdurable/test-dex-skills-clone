# Translation service on Dex (Rust)

Rust application on `dex-sdk` 1.45.8 (crates.io), run against a local Dex Server (`dexcli dev`, server 0.1.37).

## Flows

| Flow | Flow ID | Owner of | Lifetime |
| --- | --- | --- | --- |
| `SubmissionFlow` | `submission-<number>` | one customer submission; the durable promise that it is never lost | until its account accepts the document |
| `AccountFlow` | `account-<0..3>` | one vendor account: intake state, waiting list (FIFO Channel), running list | from the first document until a closed intake has drained |
| `TranslationJobFlow` | `translation-<number>` | one translation (the existing, individually tracked job; a simple version is included) | until the vendor finishes |

- A customer maps to an account with a stable FNV-1a hash modulo 4 (`model::account_for_customer`), decided inside `SubmissionFlow`.
- `submit_document` starts only a `SubmissionFlow` and returns the submission number at once. The submission starts the account if it is not running (start first, ID reuse "allow if not running"), then offers the document with an RPC under a per-attempt request ID. A refusal (waiting list full, intake closed) or an unreachable account leads to a durable 30 s Timer, then another offer. Nothing lives in process memory, so restarts lose nothing.
- `AccountFlow` admits under one lock (`intake`): refuses when closed or when 500 are already waiting. One Step takes waiting documents from the Channel, never more than the free slots (25 minus running), and starts a `TranslationJobFlow` for each with a stable Flow ID and request ID. Each job reports back through an RPC; a reconcile Step every 5 minutes also releases the slot of jobs that closed without reporting (for example stopped by an operator).
- Closing the intake (`CloseAccountIntake`): no new admission, nothing new starts, running translations finish, waiting documents are handed back to new `SubmissionFlow`s, then the account ends (`force_complete_if_channels_empty`). A later document starts a new run of `account-<n>`.
- Operators read waiting and running counts per account with the `accounts` command (Client Attribute read; no Worker needed). A job's attribute `translation` holds its state and result.

## Run

```sh
dexcli dev                                  # Dex Server on 127.0.0.1:8801, Dex Web on :8802
cargo run -- serve                          # Worker; keep it running (DEX_SERVER_ADDRESS overrides the address)
cargo run -- submit <customer> [src] [tgt] [content-ref]
cargo run -- close <account 0-3>
cargo run -- accounts                       # waiting / running per account
cargo run -- submission <number>
cargo run -- translation <number>
cargo run -- stop <translation number>
```

Vendor stub (`src/vendor.rs`) returns fixed results by content reference: `pending:...` never finishes, `reject:...` fails, anything else finishes at once.

Checks: `cargo test --lib`; `cargo test --test account_limits` (needs a running Dex Server, ideally fresh; submits 530 documents to one account and checks 25 running, 500 waiting, 5 refused and still offered, then a close). `dexcli visualize src/<flow>.rs` is valid for all three Flows.

## Assumptions

- The customer's submission number is also the translation number: `translation-<submission number>`.
- Document content is passed as a reference, not inline.
- An offer that reaches an account during its closing (running jobs still finishing) is refused and offered again after 30 s; it lands on the next run of the account after the shutdown. Waiting documents at closing time follow the same path, so they wait out the shutdown and then reopen the account. If operators want them held back longer, the re-offer pause is `REOFFER_DELAY`.
- A waiting document has no translation number Flow yet; it is visible through its submission and the account's waiting count only. Operators can look up, retry, and stop a translation only once it runs.
- Limits: translation timeout 24 h (the job fails after that and frees its slot), reconcile every 5 min, vendor poll every 5 s.
- Rare residual: if a duplicate offer of an already-finished document arrives, the account starts it again idempotently and releases the slot at the next reconcile.
- Dex Web graph directives are the ones the Rust analyzer accepts (`dex:group`, `dex:explanation`); no Summary/Display views or Actions are defined for Rust.
- No authentication or HTTP/UI layer; the controller is a command-line client.
