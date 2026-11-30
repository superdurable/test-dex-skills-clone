# Archive digitization

A Dex Flow per customer/collection fans out into OCR and color correction branches. Each branch records its current box and completed count as durable Attributes. The shared stop Attribute is locked by the stop RPC and by each box-admission Step; admission is the boundary at which a box becomes work in progress. Stopping wakes both durable one-minute waits. The two branches report to a Join, which closes the Flow only after both end. The controller supports start, stop and state; it does not call Dex's destructive StopFlow.

## Run locally

Use Node 24 and the pinned dependencies (`npm ci`). Compile with `npm run build`. Start a persistent local server with:

```
dexcli dev --open=false --flow-rendering-dir definitions --zd-data-dir .dex-data
```

Set `DEX_ADDRESS` to the server address printed by that command, then in another terminal run `npm run worker`. In a third terminal use:

```
npm run start -- city collection-1 12
npm run state -- city collection-1
npm run stop -- city collection-1
```

A collection has a permanent stable Flow ID; `DISALLOW` prevents a second run with that ID. The stop command is idempotent while the Flow is active; after closure Dex rejects it. State reads remain available on retained completed runs. Re-render the definition after source edits with `dexcli visualize src/flow.ts --schema-version 2.0 --json --out definitions/digitization`.

## Limitations

The one-minute timers enforce spacing inside each branch of a collection. They do **not** coordinate different collections for the same customer. Therefore concurrent or immediately consecutive digitizations for one customer can violate the customer-wide service limit; this implementation is not ready for that usage. A durable customer/service-wide admission mechanism is needed before enabling it.

The two service functions return fixed results immediately. Their stable keys identify a box, but real services must support idempotency or query/reconciliation by that key: Dex cannot guarantee exactly-once external effects if a server crashes after the service completes and before the Step commits. Real long-running calls also need appropriate heartbeats, timeout and recovery policies. The stub does not model the 5–20 minute processing duration. The command-line controller assumes a trusted operator; authentication is outside this sample.
