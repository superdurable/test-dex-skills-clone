# Dex translations

A translation number identifies a top-level Translation Flow. The same submission
also has a customer-facing submission number. Its durable offer loop retries
refusals on the assigned account. Each Account Flow serializes changes to a FIFO
of waiting jobs, running reservations, and its intake state. A translation calls
the vendor only after the account has reserved a slot for that run.

Closing intake freezes promotion, preserves waiting work, and drains the running
reservations. A new submission or manual retry made after intake was closed for
admission can reopen it once the drain finishes. The account Flow keeps its
durable queue and status across intake cycles.

A stop prevents a waiting translation from reaching the vendor. A translation
already authorized to call the vendor retains its slot until the call settles.
The vendor has no cancel endpoint. All attempts for one translation number use
the same vendor reference.

## Run locally

Build with Rust 1.97 or later using `cargo build --locked`. Use a Dex gRPC
endpoint you already have, or start a local instance on free ports in a
separate terminal. Give it a persistent state directory so submitted work
survives a restart.

```sh
dexcli dev --dex-port 51460 --web-port 51461 --zd-data-dir .local/dex-state \
  --connectors-mcp=false --open=false
```

Set `DEX_TEST_SERVICES_URL` in the Worker environment to the supplied service
base URL. Use the same Dex address for the Worker and controller.

```sh
export DEX_SERVER_ADDRESS=127.0.0.1:51460
target/debug/dex-translations worker
```

Run the controller in another terminal with the same `DEX_SERVER_ADDRESS`.
Its commands return JSON.

| Command | Effect |
| --- | --- |
| `submit CUSTOMER DOCUMENT LANGUAGE` | Starts a durable submission and returns its `S-…` and `T-…` numbers immediately. |
| `submission S-…` | Reads the customer submission and its current status. |
| `translation T-…` | Reads the translation status, account, and any vendor receipt. |
| `stop T-…` | Requests a stop for the current run. |
| `retry T-…` | Starts a new run for a stopped or failed translation. |
| `close account-1` | Closes intake and returns the current account counts. |
| `account account-1` | Reads one account's intake state and counts. |
| `accounts` | Reads all four accounts. |

## Operating assumptions

- The four vendor account identifiers are `account-1` through `account-4`.
  Customer IDs are hashed with a fixed mapping. Keep the account list and its
  order stable because changing them can move customers between glossaries.
- A job joins the running count when it claims a slot. That claim and intake
  close use the same lock. An account can hold up to 25 claimed slots and 500
  waiting jobs. Refused submissions remain in their own Dex runs and re-offer
  on durable timers. The account waiting count covers admitted queue entries.
- An intake close parks queued documents and finishes the running ones. A new
  submission or retry started after the close request reopens intake once the
  running count reaches zero. Older refused submissions keep re-offering and
  can join the queue once intake reopens. The timestamp comparison uses the
  Dex Server and Worker clocks, which should be synchronized.
- A stopped vendor call can still produce a translation at the vendor. Dex
  shows `stopping` until the call settles and then records `stopped`. A retry
  uses the same vendor reference, so it can recover an existing vendor receipt.
  Unconfirmed attempts hold their running slot for the vendor's six-hour
  bound before release if the Worker cannot establish the outcome.
- Completed and failed job lookups and manual retries follow Dex's closed-run
  retention. Pending submissions and account state live in open Flows.

Run `./check.sh` to validate the two Flow definitions and check the Rust build.
