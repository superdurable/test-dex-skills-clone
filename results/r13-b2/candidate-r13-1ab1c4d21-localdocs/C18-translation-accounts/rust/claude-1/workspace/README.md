# Translation service (Dex, Rust)

Run (Dex server address via `--server` or `DEX_SERVER_ADDRESS`, default 127.0.0.1:8801; vendor URL from `DEX_TEST_SERVICES_URL`):

    cargo run -- serve                          # Worker (keep running)
    cargo run -- submit <customer> <doc> <lang> # prints submission = translation number
    cargo run -- status <number>
    cargo run -- accounts                       # waiting / running per account
    cargo run -- close <1-4>                    # close an account's intake

Flows: `IntakeFlow` (durable offer loop, id `intake-<number>`), `AccountFlow` (id `account-N`: bounded
Channel waiting list, 25 worker Steps = concurrency limit, close/drain), `TranslationFlow` (id = number, vendor call
keyed by the number). Test knobs: ACCOUNT_MAX_RUNNING, ACCOUNT_MAX_WAITING, INTAKE_RETRY_SECS (20), TRANSLATION_POLL_SECS (10).

Assumptions: submission number = translation number; closing hands still-waiting documents back to their intake,
which re-offers them after the retry delay (this reopens the account, per the rule that a sent document opens it);
a duplicate admission (lost RPC reply) is harmless since the translation start and vendor call are keyed by the number;
Worker concurrency is capped at 240 slots by the server default (100 translations fit).
