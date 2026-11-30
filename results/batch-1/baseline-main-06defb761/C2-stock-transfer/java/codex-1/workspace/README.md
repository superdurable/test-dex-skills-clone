# Warehouse transfer

This is a Java Dex Flow using the released `io.superdurable:dex-sdk:1.44.0`. Build with `mvn compile`. Start a compatible Dex Server, then create `TransferRuntime.start(serverAddress, cacheDirectory)` and use its `controller`:

```java
String id = runtime.controller.startTransfer("transfer-123", "request-123",
    new Transfer("widget", "west", "east", 5, "restock"));
TransferController.State state = runtime.controller.getTransfer(id);
```

Close the runtime on shutdown and monitor `workerResult()` for a worker failure. The only staff actions requested are starting a transfer and reading its state; processing is automatic. IDs must be globally unique and never reused; retries of the same start must preserve both IDs and the entire input. State is stored in Dex, including the initial `in progress` state, and remains readable after the Flow closes until its retained data is purged.

The Flow checks fixed available stock of 100 before any stage. Values above 100 are refused. Stages 0–3 are dispatch ledger entry, source stock removal, arrival ledger entry, and destination stock addition. Each has its own checkpoint, one-hour retry budget, and stable forward reference derived from the transfer ID and stage. On failure, the recovery Step replays the uncertain stage using the same forward reference, then reverses that stage and all prior stages in reverse order using separate stable reversal references. Repeated recovery attempts reuse all references. Successful recovery records `failed`; exhausted recovery records `failed` with a reconciliation-required detail. Recovery uses one shared one-day retry budget for the complete reversal.

`Warehouse.Fixed` intentionally returns fixed results and makes no changes. A real implementation must make each call bounded and honor references durably across retries and restarts, retain reference records at least as long as the transfer and any recovery, map each stage and its inverse exactly, and ensure duplicate calls return the original result. Replaying an uncertain stage may cause it to take effect for the first time during recovery, before its inverse; that is necessary with only an idempotent mutation API and no way to query its outcome. If the uncertain forward operation can never succeed or be resolved within the recovery budget, restoration cannot be guaranteed; the recorded detail calls for reconciliation. Likewise, an outage lasting beyond the reversal budget cannot be automatically repaired by any bounded retry policy.

A real warehouse must also coordinate the availability check and stock removal against other concurrent stock changes (for example, through a durable reservation or equivalent isolation). A standalone read followed by later removal cannot guarantee sufficient stock in the presence of other writers. The supplied fixed functions have no concurrent state, and do not demonstrate this integration guarantee. Ledger reversal must restore the original ledger state, not merely append an unrelated note.

Dex retry durations govern scheduling, starting at first worker hand-out. They are not exact wall-clock deadlines: a queued or running attempt may finish after the budget, and worker unavailability before the first hand-out is outside it. Calls in a real adapter must have their own timeouts; the Flow also sets method timeouts. This project has not been validated against a real warehouse service.
