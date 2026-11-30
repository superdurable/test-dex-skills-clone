# Translation service on Dex (Rust)

Flows (src/):
- `TranslationJobFlow` (job.rs) – Flow ID = translation number `T-<id>`. Waits for its account slot,
  then calls the vendor (`idempotency_key` = translation number, heartbeats while the call runs).
  Operators look up / stop / retry it by that number.
- `AccountFlow` (account.rs) – one long-lived Flow per vendor account (`translation-account-N`),
  25 slot Steps, waiting list <= 500 (admission RPC answers Accepted / Full / Closed),
  `CloseAccountIntake` RPC, `GetAccountStatus` RPC.
- `SubmissionFlow` (submission.rs) – durable intake of one document (Flow ID = submission number
  `S-<id>`): starts the job, then offers the document to its account until accepted
  (timer loop, survives restarts; starts the account Flow if it is shut down).
- `Controller` (controller.rs) + CLI (main.rs) – submit / status / retry / stop / close-account / accounts.

## Run
    export DEX_TEST_SERVICES_URL=...      # vendor service (required)
    export DEX_SERVER_ADDRESS=127.0.0.1:8801   # Dex Server (default)
    cargo run -- serve                    # the Worker
    cargo run -- submit <customer> <document> <language>
    cargo run -- status|retry|stop <translation-number>
    cargo run -- close-account account-2 ; cargo run -- accounts ; cargo run -- account account-2
