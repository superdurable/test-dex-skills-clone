# Prescription reminders

A Rust Dex demonstration with one Flow per prescription fill. It uses the released `dex-sdk` 1.45.8 and a fixed-success SMS function. It does not call a real SMS service. Rust 1.97 or newer and `dexcli` are required.

## Run locally

```sh
cargo build --locked
mkdir -p definitions
dexcli visualize src/flow.rs --schema-version 2.0 --json --out definitions/prescription
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions --zd-data-dir "$PWD/.dex-data"
```

Use the Server address printed by `dexcli dev` in separate terminals:

```sh
export DEX_ADDRESS=127.0.0.1:8801
cargo run -- worker
cargo run -- start fill-123 request-123 +15550100000 '2026-12-01 09:00 Europe/Berlin'
cargo run -- state fill-123
cargo run -- refill fill-123
# Or, for a different active fill:
cargo run -- stop fill-456
```

The worker runs until Enter. The ID must uniquely identify a fill, not merely a patient or reusable prescription. Use the same request ID only for retries of the identical start request. IDs cannot be reused after a run ends. `state` reads committed state even after completion; immediately after starting it may be null until the first Step commits. Stop and refill are synchronous RPCs. If an RPC reports a lock conflict, timeout, or other error, the caller must retry/reconcile; do not treat an error as confirmation. First committed ending reason wins. Access to the controller must be restricted to authorized pharmacy systems; this sample has no authentication boundary.

## Model and assumptions

The patient supplies `YYYY-MM-DD HH:MM` followed by an IANA zone. Invalid dates, unknown zones, and ambiguous or nonexistent local times are unreadable. A past time is due immediately. A preparation Step records this flag and computes the initial delay relative to Dex's recorded Flow start time. A durable timer races an ending Channel; after each confirmed send the next timer is 72 hours. The state holds only the count and ending reason, so it does not grow per reminder. STOP and refill use the same state lock as sending and publish a wake-up. The send reference is the Flow ID plus the next ordinal, so retries of one send use the same reference. A real gateway must durably deduplicate references for the entire retry/retention period. No connector is used because the requested provider is a fixed-result function.

## Limits requiring resolution before production

* The SDK timer is duration-based. The initial duration is derived from Flow start but starts when the wait is registered, so worker/queue delay adds lateness. Dex timers also execute no earlier than the deadline and may execute late. This implementation cannot guarantee sending at the exact chosen wall time.
* An RPC that loses the lock to a send fails and must be retried. The lock serializes accepted actions with the send handler, but cannot prevent a previously submitted gateway request from being delivered after the patient's actual refill or STOP. Strict real-world ordering requires an atomic gateway-side suppression/cancellation protocol or another coordinated boundary; the specified deduplication capability alone cannot provide it.
* If a real gateway sends and the handler times out or crashes before its Dex commit, its outcome is unknown. Reusing the reference prevents a duplicate if the gateway honors its contract, but the counter records only committed successful handler results. A stop before reconciliation can leave it below actual sends. Production needs gateway status lookup by reference and a defined reconciliation policy. The fixed function cannot demonstrate uncertain-outcome recovery.
* The controller is a local demonstration, without a durable ingress for patient replies, authorization, gateway timeouts, or automatic retry of RPC lock conflicts. The operator/integration must ensure each event reaches Dex. This is not a production-ready implementation of the strict guarantees.
