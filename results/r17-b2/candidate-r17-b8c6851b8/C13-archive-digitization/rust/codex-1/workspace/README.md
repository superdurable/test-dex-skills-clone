# City archive digitization

One Dex Flow owns a collection's digitization. It starts separate OCR and color correction branches. Each branch admits one box, calls its service with a stable collection, service and box reference, then commits its progress. A durable one-minute timer separates successful boxes on each branch. A stop RPC sets a durable flag and wakes both branches from their timers. A short Dex lock per lane orders admission against stop while keeping the two lanes independent. Admission is the point at which a box counts as in progress, including if a worker has to recover before sending the HTTP request.

The final step waits for both branches. An exhausted provider retry budget records the affected branch as failed and lets the other branch finish or stop before Dex marks the run failed. The provider owns the processed pages and deduplicates repeated references. Dex owns the box counts and stop state.

## Run locally

Build with Rust 1.97 or later. The lockfile pins the released crates.io SDK and the other Rust dependencies.

```sh
cargo build --locked
export DEX_SERVER_ADDRESS=127.0.0.1:8801
# Set DEX_TEST_SERVICES_URL to the supplied service base URL before starting the worker.
target/debug/archive-digitization worker
```

Set `DEX_SERVER_ADDRESS` to your running Dex server's gRPC address. It defaults to `127.0.0.1:8801`. If you need a local server, start `dexcli dev` on free ports with its own persistent state directory. Keep that directory when restarting Dex. The worker runs in the foreground and prints its PID.

With a worker running, use the controller in a second terminal against the same Dex server.

```sh
target/debug/archive-digitization start C-17 120
target/debug/archive-digitization status C-17
target/debug/archive-digitization stop C-17
target/debug/archive-digitization status C-17
```

`start` accepts 0–2,000 boxes and returns the Flow ID and run ID. Repeating the same start returns the existing run. A collection ID identifies one digitization and must stay stable across retries. `stop` acknowledges the durable request. Use `status` to see when the lanes have drained, including after the worker shuts down. Each lane reports `boxes_done` and its phase. `stopped_early` means a stop left boxes unprocessed. A lane that finishes its last box reports `finished`, even if stop was requested.

## Operating assumptions

- `collection_id` is the only customer-related field in the supplied service API. The worker enforces the pause within each collection and service. If multiple collections share one provider customer account, launch them one at a time and leave at least one minute after the prior run ends.
- A worker restart can resend an admitted box with the same reference when the service finished but Dex had yet to record the receipt. The provider's reference deduplication prevents a second processing of that box. Boxes whose completion Dex already recorded advance to the next box directly.
- Stop is collection-wide. A stopped run is terminal. The supplied service contract has no resume or quota-specific response, so an unconfirmed result is retried with the same reference and becomes a visible lane failure if retries are exhausted.
