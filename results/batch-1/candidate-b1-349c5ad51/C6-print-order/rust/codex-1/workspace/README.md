# Photo print orders

A Rust Dex Flow and command-line controller for one order per Flow. The only user action is submitting an order; reading its state is a separate command. The renderer is a fixed-result function and does not call an external service. No UI or credentials are required.

## Run locally

Requires Rust 1.97 or newer, `dexcli`, and a compatible Dex Server (the SDK is pinned to 1.45.7; server-zd 0.1.17 or newer). Start a local server and Web with:

```sh
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions
```

Use the server address printed by that command in the following examples:

```sh
cargo run -- 127.0.0.1:8801 order-123 request-123 '{"photos":[{"photo_id":"a","print_size":"4x6","paper_type":"glossy"},{"photo_id":"b","print_size":"8x10","paper_type":"matte"}]}'
cargo run -- 127.0.0.1:8801 order-123
```

The submit command starts a Worker, submits the order, reads its state, waits up to two hours, and reads it again. Keep a Worker running while processing; this minimal controller hosts one for the duration of a submission. The read command works independently and also reads retained state after completion. A `null` state means the start Step has not yet committed; an invalid order fails its Flow before a state is set. The Flow status in Dex distinguishes those cases. The Flow ID identifies an order and cannot be reused; retry the same submission with the same request ID and identical input. Different submissions must use different request IDs.

## Process model

The `StartOrder` Step validates 1–200 complete lines, records Rendering and forks one `RenderPhoto` execution per line plus a join. Each line has a distinct position, including when photo IDs repeat. The per-photo Step has its own ten-minute attempt timeout and one-hour total retry policy. It reports one result to the join in the same durable commit that ends its branch. A failure route reports an exhausted branch; it does not cancel other photo renders. The join waits for every branch, sorts by position, and either stores Ready with a summary and completes with that summary, or stores Failed and fails the Flow. There are no shared mutable counters, and the join has a single consumer. State is held in a typed Dex Attribute; there are no external stores, RPCs, user actions beyond start, or SubFlows.

The fixed renderer succeeds immediately. When replacing it, return errors from the individual render Step for transient failures, bound each provider call, implement reconciliation for unknown outcomes, and have the provider honor the supplied key (Flow ID, run ID, and line position). Dex may redeliver an attempt, so exactly-once summary entries do not imply exactly-once external rendering without that provider contract. Long-running implementations must also meet the SDK heartbeat and timeout requirements. The retry-exhaustion state is an explicit assumption for an unspecified business outcome: an order with a permanently failed photo never becomes ready.

## Verification

```sh
cargo fmt --check
cargo build --locked
dexcli visualize src/flow.rs --schema-version 2.0 --json --out definitions/order
```

The FDG JSON must report `valid: true`. The fixed stub does not exercise real render latency, provider idempotency, transient errors, or retry exhaustion.

Dex checks the one-hour retry budget after an attempt fails; it does not interrupt an attempt already in progress, and a retry already scheduled may start after the budget expires. Thus this is a retry-scheduling budget, not a strict one-hour wall-clock deadline.
