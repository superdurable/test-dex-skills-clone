# Photo print orders

A TypeScript Dex Flow and a small controller. Start one `PrintOrderFlow` per order. The start Step forks one `RenderPhoto` execution per list position and a single durable Join. Each branch retries independently and reports one result to the Join; the packing Step sorts results back into order, stores the packing summary, and completes the Flow with that same summary. Positions distinguish repeated photo IDs. There are no other user actions to trigger: starting an order and reading its state are the controller's complete interface.

`OrderController.startOrder(orderId, order)` validates 1–200 photos, uses a stable Flow ID derived from the order ID, and attaches retries of the same request. Reusing an order ID with different contents conflicts. `readOrder(flowId)` reads durable state, including after completion, and reports `rendering`, `ready` with the summary, `failed` if the Flow ends without a summary, or `not-found`. The fixed renderer stands in for the external service and makes no network calls.

Each render has an independent one-hour retry-duration budget and a ten-minute attempt timeout. Dex checks the retry budget after failure; queueing and an already-started final attempt can extend elapsed time beyond an hour. Exhausting retries fails the order rather than claiming it is ready. To integrate a real renderer, make it honor the supplied stable idempotency key and cancellation signal, and reconcile uncertain outcomes by that key. Dex may replay an attempt after an uncertain failure; exactly one summary entry does not imply exactly one external invocation.

The demo configures 201 worker slots, enough for 200 simultaneously executing render Steps plus the initial scheduling Step (which finishes before rendering). A deployment must provision at least 200 available Step slots across its workers and sufficient server capacity for each maximum-size order, and scale for concurrent orders. A slot is held while a render call is running. Worker or server capacity constraints can delay dispatch.

## Run

Use Node.js 22 or 24, npm, and a compatible local Dex Server. Install with `npm ci`, run `npm run build`, and start a local server with `dexcli dev --open=false`. In a separate terminal run `npm start`. Set `DEX_FLOW_SERVICE_ADDRESS` to override `127.0.0.1:8801`, and `DEX_BLOB_CACHE` to change the local cache directory. The demo starts an order, reads it, waits for completion, and reads it again.

For the integration test, point `DEX_FLOW_SERVICE_ADDRESS` at an isolated Dex server (the test default is `127.0.0.1:18801`), then run `npm run build && npm test`. The test blocks all 200 renders until every one has started, causes one to fail once, and verifies that only that photo retries and every result appears once. Use a disposable server and state directory for tests.
