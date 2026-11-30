# City archive digitization

This is a Rust Dex application with a command-line controller and fixed-result OCR and color-correction stand-ins. One `DigitizationFlow` represents a collection. Its start step launches two independent lanes. Each lane serially admits a box, runs the service function, commits its completed count, and waits on a durable one-minute timer before admitting the next box. A stop RPC atomically sets the stop flag and wakes each lane; admission and the RPC use the same lock. A box already admitted completes before its lane stops. Both lane results are retained in Dex attributes after completion. A graceful completion request from either finished lane waits for the other lane to finish.

## Assumptions and boundaries

- Boxes are numbered 1 through `boxes`, inclusive, and the input is 1–2,000. Page contents are outside this example; the service stand-ins return immediately. The 5–20 minute processing duration describes the real services, not simulated elapsed time.
- A customer has at most one collection being digitized at a time, and the next collection for that customer is started at least one minute after the prior collection's last service work. This application does **not** coordinate different Flow IDs or enforce this assumption. Without that operating constraint it cannot guarantee the per-customer pause across collections.
- The start request ID identifies the complete immutable start request; reuse it only for an identical retry. Flow IDs may never be reused while Dex retains the prior run. Retention and authorization are deployment responsibilities; the controller assumes a trusted operator.
- Stop means a durable admission boundary: work whose admission committed before the stop is considered started, even if the worker has not yet entered the service function. Reissue a stop after a transient lock conflict or unknown response; the operation is idempotent. A stop after the Flow closes is rejected.
- Dex commits each completed box before moving to the next. The stand-ins have no external effects. Dex can retry a service invocation whose result was not committed, so replacing the stand-ins requires services that honor the supplied stable `(flow ID, lane, box)` idempotency key or an equivalent durable reconciliation mechanism. A non-idempotent real service cannot meet the no-repeat guarantee on its own. Real calls also require bounded timeouts, heartbeat/retry settings appropriate to 20-minute calls, and explicit failure recovery. This example does not implement those integrations.

## Run

Requires Rust 1.97, `dexcli`, and a compatible Dex Server. `Cargo.lock` pins the published SDK and its protocol dependency; use `--locked` when building.

```sh
cargo build --locked
dexcli dev --open=false --connectors-mcp=false --zd-data-dir ./dev-data --flow-rendering-dir ./definitions
```

Use the Dex Server address printed by `dexcli dev` (it may choose a different available port):

```sh
export DEX_ADDRESS=127.0.0.1:8801
cargo run --locked -- worker
```

Keep that terminal open. In another terminal with the same `DEX_ADDRESS`:

```sh
cargo run --locked -- start collection-123 request-123 customer-1 100
cargo run --locked -- state collection-123
cargo run --locked -- stop collection-123
cargo run --locked -- state collection-123
```

`state` returns `done`, `finished`, and `stopped_early` for each lane and the stop flag. Before the opening Step commits, lane values may be null. Press Enter in the worker terminal to shut it down gracefully; restart it to resume open runs. Dex server data must remain persistent. The default server address is `127.0.0.1:8801`; `DEX_CACHE` optionally sets the SDK blob-cache directory. Each controller invocation otherwise uses its own directory under `.cache`.

Validate the source and regenerate the graph with `./check.sh`. FDG validation does not prove runtime behavior.
