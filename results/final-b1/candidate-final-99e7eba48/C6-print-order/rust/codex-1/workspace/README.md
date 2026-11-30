# Photo print orders

A local Rust Dex application. Each order is one `PrintOrder` Flow. `ScheduleRenders` validates 1–200 lines and forks a `RenderPhoto` Step for each position, plus one `PackOrder` join. A render's retries are isolated to that Step. The Join consumes exactly one committed result from each branch; the packing Step sorts by original position, writes one durable state value, and completes with the summary. Duplicate photo IDs are allowed and represent separate order lines.

The stand-in render function returns a fixed deterministic result immediately. No network service or UI is implemented. Replacing it with a real service requires a bounded call and an idempotency key containing the stable order ID and line position, plus reconciliation after an uncertain response. The present stub has no external effect.

Each render has a 10-minute method and heartbeat timeout and a one-hour Dex retry scheduling budget. Dex checks the budget after a failed attempt; a running or already scheduled attempt can finish after the hour. If a photo exhausts retries, a recovery branch reports failure to the join. Other branches continue; after all settle the order is `failed` with the failed positions and no packing summary. This is an assumption for the unspecified exhausted-retry case. `rendering`, `ready`, and `failed` are durable states; an accepted run whose first Step has not committed yet reads as `rendering`. The fixed renderer always succeeds, so exercising the failure path requires replacing the stub or controlled fault injection.

Order IDs must be unique for the retained lifetime of the run. Supply a unique request ID for each logical start and reuse that ID only when retrying the identical request. Dex rejects reuse of an order ID. Positions are zero-based. Nonempty size and paper strings are accepted without a catalog. Staff and controller access are assumed to be local and trusted; protect Dex Server and Web behind an authenticated boundary in deployment. No connectors or credentials are required.

## Run

Requires Rust 1.97 or newer, `dexcli` 1.48, and a compatible Dex Server. SDK and transitive versions are locked in `Cargo.lock` (released `dex-sdk` 1.45.8). From this directory:

```sh
./check.sh
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions --zd-data-dir .dex-data
```

Use the server address printed by `dexcli dev` in each terminal (the default is `127.0.0.1:8801`; the CLI chooses another port if occupied):

```sh
export DEX_ADDRESS=127.0.0.1:8801
cargo run -- worker
```

Keep the worker running; press Enter in its terminal for a graceful shutdown. In another terminal with the same `DEX_ADDRESS`:

```sh
cargo run -- start order-123 request-123 sample-order.json
cargo run -- read order-123
```

Start is the only user action; read returns JSON with the state and, once ready, the complete packing summary. The start response gives the order and run IDs. Reads immediately after a start may report `rendering`. The controller propagates Dex errors, including duplicate IDs, rather than treating an uncertain start as success. For an ambiguous start retry the same complete request with the same request ID; reconcile errors before choosing a new identity.

The worker has 256 execution slots so one 200-photo order can fan out concurrently when capacity is available. Multiple orders share this capacity; production capacity must be sized to the expected load. Dex owns retained state; no other store is used. The generated FDG is for Dex Web inspection, not a separate application UI.
