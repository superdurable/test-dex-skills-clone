# Dex auction

A Rust Dex Flow and newline-JSON controller. The only external dependency at runtime is a Dex Server; there are no provider calls or UI. Rust 1.97 and the released `dex-sdk` 1.45.7 are pinned in the lockfile.

Start a local Dex Server (for example, `dexcli dev -open=false -connectors-mcp=false`), then use the server address it prints:

```sh
DEX_ADDRESS=http://127.0.0.1:8801 cargo run --quiet
```

The process starts a pull Worker and accepts one JSON command per line on stdin. Results are one JSON value per line on stdout; diagnostics go to stderr. Keep the process running while auctions are open, or run another Worker with the same definitions. EOF shuts the Worker down cleanly.

```json
{"action":"start","lot":"lot-42","request_id":"start-lot-42"}
{"action":"bid","lot":"lot-42","bidder":"Alice","amount_cents":1250}
{"action":"read","lot":"lot-42"}
{"action":"read","lot":"lot-42","before_sequence":51}
{"action":"end","lot":"lot-42","note":"Seller ended the auction"}
```

Amounts are integer US cents, avoiding floating-point rounding. A missing/blank bidder or nonpositive amount is rejected. A successful bid response contains its sequence number. `read` returns newest first and up to 50 entries; pass `next_before_sequence` as `before_sequence` to obtain the next page. Pagination is anchored by sequence, so new bids do not shift the older page. Bids removed by retention cannot be paged back to. `ending: null` means open; otherwise it contains the seller note or `InactiveUnsold`. The controller reports Dex errors as JSON errors. A write to an already completed Flow can produce a Dex inactive error; read the auction for its final state.

## Model and guarantees

One `AuctionFlow` owns one lot, identified by the supplied lot ID. Start uses a caller-supplied stable request ID and disallows ID reuse. Its initial state contains the opening time. The state Attribute holds the latest 2,000 bids, their monotonic sequence numbers, last activity, and ending. Every accepted bid is written synchronously in a locked RPC, and that commit is the acceptance and ordering point. Bids and seller close share that lock with the timeout Step. The controller retries explicit lock conflicts with backoff instead of refusing a bid for contention. No external side effects or Streams are used. The state is bounded, though each write and read serializes the retained list; throughput and payload size should be measured for a production workload.

A durable timer waits until the current inactivity deadline. On waking it takes the state lock and either ends the lot unsold or schedules another timer for the latest bid's deadline. A bid or seller close arriving after the deadline also records the inactivity ending, covering delayed timer dispatch. Closing commits the note before canceling the timer and scheduling completion. Timer and RPC decisions use the same lock so bids accepted before closure remain in state, subject to the requested 2,000-bid retention. The clock is the Worker's wall clock: machines must have reasonably synchronized clocks. Dex timer delivery may be delayed during outages, but later actions enforce the stored deadline.

An RPC timeout or transport failure can leave its outcome unknown. The Rust SDK version used here does not expose a caller-supplied RPC request ID, so the controller retries only explicit lock conflicts, never ambiguous failures. Callers must reconcile an ambiguous result rather than blindly resubmit a bid. This minimal controller does not provide durable idempotency keys for reconciling identical bids. Server storage must be configured for durable persistence; the `dexcli dev` strict durability default is appropriate for local exploration.

## Verification

`cargo check` compiles the application. A local Dex Server was used to exercise start, invalid and valid bids, seller close, retained terminal reads, and pagination across 51 bids. Automated concurrency, crash recovery, and accelerated inactivity tests are not included; these need real-server integration coverage before relying on the implementation in production.
