# Meter reading process

TypeScript / Node 24, `@superdurable/dex` 1.45.16, dexcli 1.48.0 and local server 0.1.37. No UI or real service calls are included. `src/meter-flow.ts` owns the durable queue, executes consumption before leak checking, and stores the number of completed deliveries for the current run. `src/controller.ts` is the gateway integration boundary: `acceptReading` publishes to the current meter run or starts one, and `readState` reads the current/latest run. `src/index.ts` wires the worker and client. The two service functions return fixed results.

```
npm ci
npm run check
dexcli dev -open=false -connectors-mcp=false -flow-rendering-dir definitions
```

Use Node 24. In another process, import `startApplication` from `dist/index.js`, await it, call `app.controller.acceptReading({ meterId: 'meter-1', sequence: '1', volume: 2 })`, then `app.controller.readState('meter-1')`, and finally `app.close()`. A successful `acceptReading` means Dex accepted the delivery, not that processing finished. Read state only after a run exists. The count resets on a new run and counts completed deliveries, including repeated deliveries that Dex does not deduplicate. Flow IDs hash the meter ID; sequence is a string to preserve large integer identifiers exactly.

The Flow drains a FIFO channel one reading at a time. `forceCompleteIfChannelsEmpty` makes the empty check and close atomic with concurrent publications. A publication rejected because a run closed is retried via start; an already-started race returns to publication. Request IDs make RPC retries idempotent while retained in a run, but the server keeps a bounded deduplication window and does not share it across runs. The consumption integration must use `(meterId, sequence)` as its idempotency reference. A retry can repeat both service calls, so a real leak check must be safe to repeat, including after an unknown outcome. No uniqueness or ordering is inferred from sequence numbers.

## Boundaries for production

* Arrival order is guaranteed inside one controller process for calls submitted in order. For multiple gateway/controller instances, the gateway must route each meter to a single ordered admission lane, wait for durable acknowledgement, and retry an uncertain/failed admission before sending later readings. A distributed ordered ingress is not implemented here; without one, independent concurrent arrivals have no shared arrival order. The local lane is removed when its pending calls finish.
* The gateway must retry errors and keep a reading until acknowledged. The controller propagates service and network errors and rejects queued later admissions after an earlier admission fails. The gateway must preserve order while retrying. Closing races are retried internally.
* The SDK's Step retry budget defaults to four hours. If a real service remains unavailable beyond that, the run can fail with queued readings; operator recovery and replay are not implemented. Thus this example does not yet guarantee eventual processing through an arbitrarily long outage. The stubs do not exercise this failure path.
* Retained completed run history is Dex server data, not a running per-meter worker. Configure server retention for the intended operational policy. Progress is per run, not a lifetime consumption total.
* Protect the controller and Dex endpoints with the deployment's authentication and authorization. Configure capacity and scale against real gateway traffic before production.
