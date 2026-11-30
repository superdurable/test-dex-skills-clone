# Archive digitization

A TypeScript Dex Flow and command-line controller. Uses Node 24, @superdurable/dex 1.45.16 and dexcli 1.48.0. No UI, credentials, connectors, or external service calls are needed. The service functions return fixed results immediately; they do not simulate the 5–20 minute processing time.

## Run locally

```sh
npm ci
npm run check
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions --zd-data-dir .dex-data
# In another terminal, use the server address printed by dexcli:
export DEX_ADDRESS=127.0.0.1:8801
npm run worker
# In another terminal with the same DEX_ADDRESS:
npm run controller -- start collection-123 customer-123 20
npm run controller -- state collection-123
npm run controller -- stop collection-123
```

Use the actual server port printed by `dexcli dev` (it finds a free port). Retain `.dex-data` across server restarts. Restart the worker with the same address. Each collection ID is permanently unique; repeat a start with the exact same arguments to retry the same request. A different input under the same ID is a conflict. State remains readable after completion. The controller is a local trusted boundary, not an authenticated multi-user service.

## Model and assumptions

One collection is one Flow. A fork launches the OCR and color branches independently. Each branch reserves one box at a time, calls its fixed service, commits its count, and waits for a durable 60-second timer before reserving the next box. The two branches join when each finishes or stops. A single stop RPC atomically sets the stop flag and wakes each branch's separate stop channel. Reservation and stop take the same short lock: a reservation committed first counts as a started box and completes; a stop committed first prevents that reservation. A branch whose last box is complete reports full completion even if stop is also requested. A branch waiting between boxes stops without waiting for the remainder of the timer. Progress and early-stop flags are stored as Dex Attributes, not inferred from history.

**Customer-wide limitation:** the pause is enforced within each collection and service, not across different collection Flows for the same customer. This implementation assumes an operator does not run or start overlapping collections for the same customer within the service's one-minute interval. The controller does not enforce that assumption. A shared durable customer/service scheduler or equivalent provider-side rate limit is required before removing it.

Box completion is committed synchronously with its count and next movement. Dex may retry an uncommitted service call after a crash, so exactly-once effects require a real provider to deduplicate the supplied stable `flowId:service:box` key and reconcile an uncertain result. The fixed functions have no effects. A real implementation must provide bounded, abortable calls, honor the key across retries, and reconcile uncertain outcomes; the placeholders do not establish those provider guarantees. The 21-minute method and heartbeat limits and 65-minute retry budget accommodate the stated service duration, but prolonged failure currently fails the Flow rather than presenting an operator recovery action.

The controller validates input before starting. The Flow also checks it. `state` reads retained Attributes and then Flow status in a separate call; the two snapshots can differ briefly while work is progressing. A stop is idempotent while active, and a closed or missing Flow is reported as such. Counts default to zero until initialized, and early-stop flags become true once each branch has observed the stop.

## Verification

`npm run check` compiles and renders FDG 2.0. Local runs `archive-complete` (one box) and `archive-example` (two boxes, stopped after one per branch) completed against server-zd. A worker restart was exercised with `archive-restart` while both branches had one box complete and were waiting; the resumed run retained both counts and accepted stop. The placeholders return immediately, so a stop during a long in-flight real provider call and provider-side deduplication were not tested.
