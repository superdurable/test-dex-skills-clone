# Photo print orders

A local TypeScript Dex application. One `PrintOrderFlow` owns each order. Its dispatch Step fans out one `RenderPhoto` Step per input position; a Dex Join waits for all results. Each branch commits its own result exactly once through the Join, and the final Step sorts results into input order, stores the packing summary, marks the order ready, and completes with that summary. The position, rather than photo ID, identifies an order line, so repeated photo IDs are supported.

The only user actions are starting an order and reading it. The CLI is the minimal controller; there is no UI, connector, or real external service. The renderer is a fixed-result function. There are no human approval actions. Dex stores status and summary, and the Client can read them after completion.

## Run

Use Node 22 or 24 (the SDK's supported LTS versions), npm, and a compatible `dexcli`. This project pins SDK 1.45.16 and was checked with dexcli 1.48.0. Run:

```sh
npm ci
npm run check
mkdir -p .dex-data
dexcli dev --flow-rendering-dir definitions --zd-data-dir .dex-data --open=false --connectors-mcp=false
```

Use the Server address printed by `dexcli dev` in each of the following commands. Keep the Worker running in a separate terminal:

```sh
DEX_ADDRESS=127.0.0.1:8801 npm start -- worker
DEX_ADDRESS=127.0.0.1:8801 npm start -- start order-42 example-order.json
DEX_ADDRESS=127.0.0.1:8801 npm start -- read order-42
```

An order file has `photos`, an array of 1–200 entries with nonempty `photoId`, `printSize`, and `paperType` strings. A stable order ID cannot be reused for a different request. Repeating the same start attaches to the original run. Read returns `rendering` until the summary is committed and `ready` with the summary afterwards. The Worker requests 200 Step slots plus one RPC slot; the Server must support that capacity, and additional concurrent orders require additional Worker capacity to avoid queueing. Production access to Dex must be behind an authenticated, authorized boundary.

## Retry and operational assumptions

A render attempt has a ten-minute timeout and heartbeat budget. Each photo has an independent one-hour retry scheduling budget with exponential backoff. Dex checks that budget after a failed attempt; it is not a hard deadline for a running or queued attempt. On exhaustion, the branch ends without reporting to the join: other branches continue, and the order stays rendering and cannot be packed. An operator can inspect the failed branch in Dex Web. There is no requested manual recovery action; recovery from exhausted retries requires an operational intervention or a new order ID.

The fixed renderer completes immediately and cannot exercise transient failure or long-running behavior. A real renderer must honor cancellation, use the provided stable `flowId:photo:position` idempotency key, and reconcile uncertain outcomes; otherwise retries cannot guarantee that the external rendering effect happens only once. The packing summary itself is committed once by the all-branches join. The local check validates compilation and the FDG; it does not establish behavior of a real render service.
