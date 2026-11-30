# Warehouse transfers

Java 17+, Maven, Dex SDK 1.44.0 and a compatible Dex Server are required. This is a local demonstration: `Warehouse` is deliberately a fixed-result stand-in (balance 100; mutations succeed without storing anything). It contacts no external system. The user operations are start and read; there are no approval or cancellation actions.

```sh
./check.sh
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions
mvn dependency:build-classpath -Dmdep.outputFile=classpath.txt
DEX_ADDRESS=127.0.0.1:8801 java --enable-native-access=ALL-UNNAMED -cp "target/classes:$(cat classpath.txt)" warehouse.Main start transfer-1 request-1 west east widget 5 'optional note'
# In another terminal, using the same server address:
DEX_ADDRESS=127.0.0.1:8801 java --enable-native-access=ALL-UNNAMED -cp "target/classes:$(cat classpath.txt)" warehouse.Main read transfer-1
```

Use the actual Server address printed by `dexcli dev`. The start command also runs the Worker until interrupted; keep a Worker running for pending work. `TransferController` exposes the same start/read operations for embedding. Choose a unique permanent transfer ID and stable request ID for retries of the same request; reuse with changed input is invalid. State is retained in Dex Attributes. The start operation initializes the status to in progress so it can be read before the first Step executes. Invalid input and insufficient stock are refused.

Four separately checkpointed Steps execute in order. Their stable references are derived from the transfer ID and operation name. Recovery first repeats the uncertain forward operation with its original reference, then issues distinct, stable reversal references in reverse order. A recovery attempt can be retried from the beginning because every operation must deduplicate its reference. The fixed-result stand-in has no real ledger or stock and does not demonstrate provider-side deduplication. A real adapter must persist references atomically with changes, retain them for the entire lifetime of possible retries, serialize duplicate calls, and make each reversal exactly undo the corresponding operation. It must bound each call and throw on an unavailable or uncertain result. The reversal contract must tolerate a delayed duplicate forward call after a reversal.

## Limitations and assumptions

This implementation is **not a complete implementation of the requested timing and stock guarantees**. Dex retry `totalDuration` is measured from the first attempt, checked after failure, and does not cut off a running attempt or a queued retry. Consequently the configured one-hour and one-day retry budgets are approximate, not hard deadlines. Worker unavailability can also delay a first attempt or recovery indefinitely. A hard deadline needs a durable watchdog and careful fencing of late warehouse calls; this has not been implemented.

If recovery exhausts its retry budget, the Flow reports failed with `Reversal unresolved; manual reconciliation required`. It cannot guarantee restoration when the warehouse remains unavailable for the whole recovery window. Idempotency alone cannot establish whether a timed-out operation occurred while the warehouse is unreachable. Once available, repeating the original reference and then reversing resolves it, provided the warehouse satisfies the contract above. The current Flow does not automatically resume after recovery is exhausted.

The check and the source removal are separate operations; concurrent transfers or other stock changes can invalidate the balance check. A real warehouse must supply an atomic reservation or conditional debit with an idempotent reference and appropriate release, or externally serialize all changes to a product at a source. The fixed balance cannot demonstrate this. The status may remain in progress on an unexpected failure of the initial balance check, because that Step has no recovery route. These gaps must be resolved before production use.

Assumptions: source and destination differ; quantities are positive whole units; notes may be absent; IDs are never reused; no UI or real integration is required. Dex Web provides process management. No connector is used for the requested fixed-result functions.
