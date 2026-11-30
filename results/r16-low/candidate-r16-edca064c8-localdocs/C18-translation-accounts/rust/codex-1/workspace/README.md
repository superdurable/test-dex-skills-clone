# Document translation

Submission is a durable Dex Flow started by the controller. It assigns a vendor account from a stable customer hash and reoffers its ticket on a timer whenever admission is refused or uncertain. It keeps the last attempt result and controls operator retries.

Four vendor account Flows own their respective FIFO waiting lists and active reservations. Admission, dispatch, and close serialize on the account state. Each reservation starts a separate top-level translation Flow. The account tracks its exact Dex run through completion and records the result back on the submission before releasing the reservation.

A close pauses the waiting list and lets reserved jobs settle. A fresh offer after the account has shut down reopens it and resumes the FIFO. The idle account record stays available for status reads.

## Run locally

Use Rust 1.97 or newer, a C/C++ build toolchain, CMake, and a compatible Dex
Server. The released Dex SDK and the other Rust dependencies are pinned by
`Cargo.toml` and `Cargo.lock`. Build with `cargo build --locked` or install the
command with `cargo install --locked --path .`.

For a fresh local server, run this in a separate terminal. Use free ports and
keep the same state directory when restarting that server.

```sh
dexcli dev --dex-port 8801 --web-port 8802 --zd-data-dir .local/dex-state --connectors-mcp=false --open=false
```

Set `DEX_TEST_SERVICES_URL` to the provided service's base URL. Start the Worker
and leave it running while using the controller. `DEX_SERVER_ADDRESS` defaults
to `127.0.0.1:8801`. The global `--dex-address` option overrides it.

```sh
cargo run --locked -- worker
```

## Controller

All successful commands write a JSON response. In the examples below,
`$submission` is the number returned by `submit` and `$translation` is the
translation number shown by `submission-status`.

```sh
cargo run --locked -- submit customer-42 contract.pdf de
cargo run --locked -- submission-status "$submission"
cargo run --locked -- job-status "$translation"
cargo run --locked -- stop "$translation"
cargo run --locked -- retry "$translation"
cargo run --locked -- accounts
cargo run --locked -- accounts account-2
cargo run --locked -- close account-2
```

A submission number is issued after Dex durably accepts the submission, even if
its account has no room. For caller-side retries after an uncertain response,
supply your own `--submission-number S-<uuid>` and repeat the same fields and
number. An accepted translation uses the `T-` number from that submission as
the vendor reference across all automatic and operator retries.

## Operational behavior

- Set the account names and customer routing before accepting documents. The
  four vendor identifiers are `account-1` through `account-4`. Customer IDs are
  case-sensitive and their exact bytes determine the account.
- The running count includes committed reservations from dispatch through
  reconciliation. The waiting count includes only tickets admitted to the
  account's FIFO. Refused tickets wait in their own Dex submission Flows.
- Close takes effect at the reservation boundary. It pauses waiting tickets and
  drains existing reservations. The closed account has no active dispatch
  Steps. A fresh offer, including an automatic reoffer of a refused ticket,
  reopens it. The same account record retains its waiting list across intakes.
- Stop applies once a translation job has started. A stop received before
  authorization skips the vendor call. After authorization, the vendor API has
  no cancellation operation, so the job holds its slot until the call settles.
  A stopped job can therefore have a vendor result. Retry is available after
  the recorded outcome is stopped or failed and uses the original account.
- Each attempt is a separate top-level Dex run under a unique Flow ID. The
  controller uses the stable translation number to find the current attempt.
  The submission keeps its latest result so status remains readable when Dex
  expires the closed attempt run.

Run `cargo test --locked` to check capacity, FIFO ordering and drain behavior
against a full waiting list. Run `scripts/check-flows.sh` to validate all
three Flow graphs.
