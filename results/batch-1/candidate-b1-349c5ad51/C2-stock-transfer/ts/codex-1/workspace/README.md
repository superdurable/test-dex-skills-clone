# Warehouse transfer

A TypeScript Dex Flow with a minimal command-line controller. The fixed warehouse adapter reports 100 units and treats each operation as successful; it does not connect to any service or maintain inventory. Node 22 or 24 is supported by the released Dex SDK.

```sh
npm ci
npm run build
npm run visualize
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir .dex
# In another terminal:
npm start -- worker
# In another terminal:
npm start -- start transfer-123 '{"source":"A","destination":"B","product":"widget","quantity":3,"note":"restock"}'
npm start -- read transfer-123
```

`start` and `read` are the user actions. The CLI `start` waits up to 60 seconds for completion; the exported `TransferController.startTransfer` returns when Dex accepts the start. `readTransfer` returns the retained status, or undefined for an unknown ID. A status absent while the first step is being scheduled is reported as `in progress`. A failed transfer also reports recovery `restored` or `unconfirmed` when applicable. Keep a worker running to process unfinished transfers. Set `DEX_SERVER` to the server address and `DEX_CACHE` to the blob cache directory if necessary.

Choose a unique transfer ID for each immutable request; retry a start with the same ID and exactly the same input. Dex deduplicates that start using the ID and request ID, and prevents ID reuse. Callers must not reuse an ID with different input: the server does not compare the inputs on a duplicate start.

## Flow design and limits

One `TransferFlow` owns one transfer. A read-only stock check precedes dispatch, source removal, arrival, and destination addition, each in a separate committed Step. The status and recovery result are durable Attributes. There are no human decisions, RPCs, Channels, Timers, external store, connectors, or UI. The stub is constructor-injected. No shared state is modified by the controller. Each stage has a one-hour Dex retry budget; one recovery Step reverses in reverse order with a one-day retry budget. Each attempt has a 10-second timeout. Dex retry duration starts at the first worker handout and is checked after failure: queue delays and a final attempt can extend elapsed time beyond these budgets. An unavailable worker can delay the first attempt indefinitely.

Every forward and reverse operation uses a stable, distinct reference derived from the Flow ID, Flow start time, direction, and stage. The warehouse implementation must durably deduplicate each reference for at least the entire transfer and recovery period, return the original outcome on replay, and honor cancellation; these guarantees are not provided by the fixed-result stub. On an uncertain failed stage, recovery replays that stage with the same reference before reversing it and prior stages. This can cause the failed stage to occur during recovery if it had not occurred before; it ensures that its subsequent reversal is meaningful under the stated idempotency contract. Each recovery attempt repeats that sequence safely under the same contract.

An unavailable warehouse can outlast the recovery budget. In that case the Flow records `failed` with `recovery: unconfirmed`; it cannot honestly guarantee restoration. The check and removal are separate operations, so a real warehouse must additionally provide stock reservation or an atomic conditional removal, coordinated with other stock changes, to prevent concurrent transfers from overselling. The given interface does not supply such a guarantee. These limitations mean the fixed-result example is not a production inventory implementation.
