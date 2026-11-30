# Photo print orders

A Rust Dex Flow for one order. The only user actions are start and read; renders and packing happen automatically. `render_photo` is a fixed-result stand-in, with no network calls.

## Run

Requires Rust 1.97 or newer, `dexcli`, and a compatible Dex Server. In one terminal run `dexcli dev -open=false`; note the Dex Server address it prints (the CLI may choose a different port). In another:

```sh
export DEX_SERVER_ADDRESS=127.0.0.1:8801 # replace with the printed address
cargo run -- worker
```

Keep that Worker running. From a third terminal, with the same environment:

```sh
cargo run -- start order-123 example-order.json
cargo run -- read order-123
```

The read returns `rendering`, or `ready` with the packing summary. Order IDs must be unique. Repeating the same start with the same ID and identical input attaches to the existing start; a different order with the same ID is rejected. The controller accepts 1–200 entries with nonempty fields. Repeated photo IDs are allowed: the order position identifies each print independently.

## Process design

The start writes the initial rendering state and forks one render Step per input position plus one join. Each Step retries independently, with a one-hour retry scheduling budget, a ten-minute attempt and heartbeat timeout, and exponential backoff capped at one minute. Dex checks the budget after a failed attempt; a last attempt can finish after an hour. Exhausted render retries end only that branch, leaving the order rendering and the join waiting, while other branches continue. Operator intervention is required for an exhausted branch. There is no automatic recovery action in this minimal controller.

The join consumes one committed result per branch, orders the results by input position, and atomically stores the `ready` state and requests completion with the same summary. The state attribute is readable after completion. The Worker has 256 concurrent task slots so a single 200-photo order can run concurrently, subject to server and host capacity. No shared lock surrounds render calls.

For a real render service, replace the fixed function with a bounded call and return retryable `HandlerError`s on transient failures. Give each service call an idempotency key derived from the order identity and input position, and reconcile uncertain outcomes: Dex may rerun a call after a Worker failure even though its external effect occurred. The example's fixed function is naturally idempotent. Do not treat a join's exactly-once summary entry as a guarantee of exactly-once external execution.

The process uses Dex SDK 1.45.7 and SYNC durability by default. Keep the Flow, Step, persistence names and serialized fields compatible with existing open runs during future deployments. The demo has no credentials, authorization layer, real render integration, or UI.
