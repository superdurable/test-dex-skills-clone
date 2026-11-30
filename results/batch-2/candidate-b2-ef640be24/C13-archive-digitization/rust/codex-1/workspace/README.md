# Archive digitization

This is a Rust Dex Flow and a command-line controller. One Flow represents one collection digitization. It forks OCR and color tracks, each in box order, and joins them when both report completion. Each track stores its own completed count, finished flag and early-stop flag in Dex Attributes. A one-minute durable Timer separates boxes in a track; the stop RPC wakes either waiting track. A short shared lock makes the stop decision atomic with reserving a box: once reserved, a box is treated as in progress and finishes before the track stops. The service functions are fixed-result, immediate, and have no external effects.

The controller chooses the Flow ID and request ID. Use a new, globally unique Flow ID for each digitization and a stable, unique request ID for each start request. Flow ID reuse is disallowed. A stop call may encounter a lock conflict while a box is being reserved; retry the same stop request if that occurs. Status reads remain available after a run completes, subject to Dex retention. A newly started run can briefly show null progress before its first Step executes.

## Run locally

Requires Rust 1.97 and compatible Dex Server and dexcli. The manifest pins released SDK 1.44.0 and its protocol and cache crates. From this directory:

```sh
cargo build --locked
mkdir -p definitions
dexcli visualize src/main.rs --flow Digitization --json --out definitions/digitization
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions --zd-data-dir .dex-data
```

Use the server address printed by `dexcli dev` in each terminal (it may select a different port). Keep the worker running:

```sh
export DEX_SERVER=127.0.0.1:8801
target/debug/archive-digitization worker
```

In another terminal, with the same `DEX_SERVER`:

```sh
target/debug/archive-digitization start collection-001 start-001 customer-001 100
target/debug/archive-digitization status collection-001
target/debug/archive-digitization stop collection-001
target/debug/archive-digitization status collection-001
```

The worker stops on Enter. Restart it against the same server to resume durable work. Keep the Dex Server's data directory across server restarts. The fixed service results are immediate, so they do not simulate a 5–20 minute box.

## Limits

The one-minute pause is enforced independently inside each collection run. Simultaneous collections for the same customer are not coordinated; running those concurrently can violate the customer-wide service limit. Restrict each customer to one active collection externally until a durable customer/service scheduler is added. This is a functional gap if concurrent collections for one customer are permitted.

A real service can succeed before Dex commits the completion checkpoint. The stand-ins have no effect to repeat; replacing them requires the service to honor the supplied stable Flow/kind/box idempotency key, plus bounded calls and reconciliation of uncertain outcomes. Dex checkpoints alone cannot guarantee exactly-once external effects. The example does not implement service failures, quota detection, authentication, or authorization. Stop is an explicit archivist action. Do not use this demonstration as a production integration without addressing these points.
