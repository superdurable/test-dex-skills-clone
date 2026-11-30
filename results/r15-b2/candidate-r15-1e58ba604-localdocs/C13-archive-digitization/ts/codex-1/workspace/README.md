# Archive digitization

Each digitization owns a Dex Flow. Its OCR and color correction branches run in parallel and independently take boxes in numeric order. Each branch commits a box admission, calls its service with a stable reference, then commits the new count before waiting one minute on a Dex Timer. Each branch can wake early on its own stop signal. A branch that has finished requests graceful completion, which closes the Flow when both branches have ended.

The archivist's stop RPC and the short admission Steps share a lock. A committed admission marks the current box as in flight. The RPC sets a durable stop flag and wakes both cooldowns. The Worker finishes admitted boxes and does not admit any more after the stop commits. An interrupted service call retries its original reference. If the service cannot confirm the outcome within the retry budget, that branch records a failure and the other continues independently.

## Run locally

Use Node.js 22 or 24 and a Dex Server compatible with the pinned SDK. Keep the Dex Server state directory across restarts. The Worker reads the service URL from `DEX_TEST_SERVICES_URL` and sends the requests in [SERVICES.md](SERVICES.md).

```sh
npm ci
npm run build
npm run visualize
```

Point the application at your Dex Server's gRPC address. To launch an isolated local Dex Server, choose two unused ports and a new state directory under this project.

```sh
dexcli dev --dex-port 18801 --web-port 18802 \
  --zd-data-dir "$PWD/.dex/local-state" \
  --flow-rendering-dir "$PWD/.dex/definitions" \
  --connectors-mcp=false --open=false
```

In the Worker terminal, set `DEX_TEST_SERVICES_URL` to the provided URL and run:

```sh
export DEX_SERVER_ADDRESS=127.0.0.1:18801
npm run worker
```

With the same `DEX_SERVER_ADDRESS` in the controller terminal:

```sh
npm run archive -- start C-17 120
npm run archive -- status C-17
npm run archive -- stop C-17
npm run archive -- status C-17
```

The controller is a local CLI over the Dex Client. Each command prints JSON. `start` accepts 1–2,000 boxes and returns the Flow and run IDs immediately. Repeating the same start returns the same retained run ID. A different box count for the same collection ID is a conflict. `stop` acknowledges the durable stop flag. `status` reads the committed count, current phase, and `stoppedEarly` for each branch. A branch that finishes its final box while draining reports `completed`. A service failure is reported separately as `failed` with the last confirmed count.

## Assumptions

- The collection ID is the stable identity of one digitization and the service pacing scope, since the endpoints expose only `collection_id`. A new edition of a collection needs a new ID.
- A box is in flight as soon as Dex commits its admission. If a stop races with admission, the order of those commits determines whether the box is included.
- HTTP 429 means the provider declined the box. The branch waits one minute before another admission attempt, with the same reference. Uncertain responses retry the admitted box using its original reference so the provider can return any already-completed result.
- Status is available while Dex retains the run. The services' reference deduplication protects completed boxes even if a previous response was lost.
